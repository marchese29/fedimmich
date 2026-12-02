import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { columns } from 'src/database.js';
import { buildRemoteUri, isValidPeer, parseHandle, peerHost } from 'src/fedimmich/uri.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_shadow_user';

type Tables = {
  [TABLE]: { userId: string; instance: string; handle: string };
};

type FedimmichDB = Kysely<DB & Tables>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** First key of a two-key advisory lock, so it cannot meet Immich's one-key `DatabaseLock` values. */
export const SHADOW_USER_LOCK = 73_431_002;

export type ShadowUser = { userId: string; instance: string; handle: string };

export type ShadowUserInput = {
  instance: string;
  userId: string;
  handle: string;
  name: string;
  avatar?: { changedAt: Date; extension: string };
};

export class InvalidShadowUserError extends Error {}

export class ShadowUserConflictError extends Error {}

@Injectable()
export class ShadowUserRepository {
  private db: FedimmichDB;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  get(userId: string): Promise<ShadowUser | undefined> {
    return this.db.selectFrom(TABLE).selectAll().where('userId', '=', userId).executeTakeFirst();
  }

  async isShadow(userId: string): Promise<boolean> {
    return (await this.get(userId)) !== undefined;
  }

  /** True when the user is a shadow user of an instance that is not in `trusted`. */
  async isIndirect(userId: string, trusted: string[]): Promise<boolean> {
    const shadow = await this.get(userId);
    return shadow !== undefined && !trusted.includes(shadow.instance);
  }

  /** Shadow users of the `trusted` instances, newest first. */
  async getDirectUsers(trusted: string[]) {
    if (trusted.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('user')
      .innerJoin(TABLE, `${TABLE}.userId`, 'user.id')
      .select(columns.userAdmin.map((column) => `user.${column}` as const))
      .where(`${TABLE}.instance`, '=', sql<string>`any(${trusted})`)
      .where('user.deletedAt', 'is', null)
      .orderBy('user.createdAt', 'desc')
      .execute();
  }

  async upsert(input: ShadowUserInput): Promise<void> {
    const profile = toProfile(input);
    const { instance, userId, handle, name } = input;
    const fields = { email: `${handle}.invalid`, name, ...profile };

    await this.db.transaction().execute(async (trx) => {
      // A row that does not exist yet cannot be locked, so concurrent upserts of one ID queue here instead.
      await sql`SELECT pg_advisory_xact_lock(${SHADOW_USER_LOCK}, hashtext(${userId}))`.execute(trx);

      const user = await trx.selectFrom('user').select('id').where('id', '=', userId).executeTakeFirst();
      const shadow = await trx.selectFrom(TABLE).select('instance').where('userId', '=', userId).executeTakeFirst();

      if (user && shadow?.instance !== instance) {
        throw new ShadowUserConflictError(`User ${userId} already exists and is not a user of ${instance}`);
      }

      if (user) {
        await trx.updateTable('user').set(fields).where('id', '=', userId).execute();
        await trx.updateTable(TABLE).set({ handle }).where('userId', '=', userId).execute();
        return;
      }

      const group = await trx.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
      await trx
        .insertInto('user')
        .values({
          ...fields,
          id: userId,
          password: null,
          oauthId: null,
          pinCode: null,
          storageLabel: null,
          isAdmin: false,
          shouldChangePassword: false,
          clusterGroupId: group.id,
        })
        .execute();
      await trx.insertInto(TABLE).values({ userId, instance, handle }).execute();
    });
  }
}

type Profile = { profileImagePath: string; profileChangedAt: Date };

const invalid = (what: string): never => {
  throw new InvalidShadowUserError(`Invalid shadow user: bad ${what}`);
};

const toProfile = ({ instance, userId, handle, avatar }: ShadowUserInput): Profile => {
  if (!isValidPeer(instance)) {
    invalid('instance');
  }
  if (!UUID_RE.test(userId)) {
    invalid('user id');
  }
  if (parseHandle(handle)?.host !== peerHost(instance)) {
    invalid('handle');
  }
  if (!avatar) {
    return { profileImagePath: '', profileChangedAt: new Date() };
  }
  return {
    profileImagePath: buildRemoteUri({
      kind: 'avatar',
      peer: instance,
      userId,
      file: `${avatar.changedAt.getTime()}.${avatar.extension}`,
    }),
    profileChangedAt: avatar.changedAt,
  };
};
