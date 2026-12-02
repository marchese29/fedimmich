import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { buildRemoteUri, isValidPeer, parseHandle, peerHost } from 'src/fedimmich/uri.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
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

  constructor(@InjectKysely() private immichDb: Kysely<DB>) {
    this.db = immichDb.withTables<Tables>();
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

  async upsert(input: ShadowUserInput): Promise<void> {
    const profile = toProfile(input);
    const { instance, userId, handle, name } = input;
    const fields = { email: `${handle}.invalid`, name, ...profile };

    // Immich's repositories take `Kysely<DB>`, so the transaction starts there and the fork table is added after.
    await this.immichDb.transaction().execute(async (immichTrx) => {
      const trx = immichTrx.withTables<Tables>();
      // A row that does not exist yet cannot be locked, so concurrent upserts of one ID queue here instead.
      await sql`SELECT pg_advisory_xact_lock(${SHADOW_USER_LOCK}, hashtext(${userId}))`.execute(trx);

      const user = await trx.selectFrom('user').select('id').where('id', '=', userId).executeTakeFirst();
      const shadow = await trx.selectFrom(TABLE).select('instance').where('userId', '=', userId).executeTakeFirst();

      if (user && shadow?.instance !== instance) {
        throw new ShadowUserConflictError(`User ${userId} already exists and is not a user of ${instance}`);
      }

      const users = new UserRepository(immichTrx);
      if (user) {
        await users.update(userId, fields);
        await trx.updateTable(TABLE).set({ handle }).where('userId', '=', userId).execute();
        return;
      }

      const group = await new ClusterGroupRepository(immichTrx).create();
      await users.create({
        ...fields,
        id: userId,
        password: null,
        oauthId: null,
        pinCode: null,
        storageLabel: null,
        isAdmin: false,
        shouldChangePassword: false,
        clusterGroupId: group.id,
      });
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
