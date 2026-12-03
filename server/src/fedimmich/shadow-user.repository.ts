import { Injectable } from '@nestjs/common';
import { Kysely, Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { columns } from 'src/database.js';
import { differs } from 'src/fedimmich/distinct.js';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { UUID_RE, buildRemoteUri, isValidPeer, peerHost } from 'src/fedimmich/uri.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_shadow_user';

/** First key of a two-key advisory lock, so it cannot meet Immich's one-key `DatabaseLock` values. */
export const SHADOW_USER_LOCK = 73_431_002;

export type ShadowUser = { userId: string; instance: string; handle: string };

export type ShadowAvatar = { changedAt: Date; extension: string };

export type ShadowUserInput = {
  instance: string;
  userId: string;
  name: string;
  /** `keep` leaves the stored avatar as it is. */
  avatar?: ShadowAvatar | 'keep';
};

export class InvalidShadowUserError extends Error {}

export class ShadowUserConflictError extends Error {}

@Injectable()
export class ShadowUserRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  get(userId: string, trx: Kysely<FedimmichDB> = this.db): Promise<ShadowUser | undefined> {
    return trx.selectFrom(TABLE).selectAll().where('userId', '=', userId).executeTakeFirst();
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

  /** Creates or updates the user; true when a row was written. Runs in `trx` when given. */
  upsert(input: ShadowUserInput, trx?: Kysely<FedimmichDB>): Promise<boolean> {
    if (trx) {
      return this.upsertIn(trx, input);
    }
    return this.db.transaction().execute((trx) => this.upsertIn(trx, input));
  }

  /** Deletes the user if it is a shadow user of `instance`; true when it did. */
  async delete(userId: string, instance: string, trx: Kysely<FedimmichDB> = this.db): Promise<boolean> {
    const result = await trx
      .deleteFrom('user')
      .where('id', '=', userId)
      .where('id', 'in', trx.selectFrom(TABLE).select('userId').where('instance', '=', instance))
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  /** Empties the avatar of shadow users of instances not in `trusted`; returns the old avatar paths. */
  async clearAvatars(trusted: string[]): Promise<string[]> {
    const old = this.db
      .selectFrom('user')
      .innerJoin(TABLE, `${TABLE}.userId`, 'user.id')
      .select(['user.id', 'user.profileImagePath'])
      .where('user.profileImagePath', '<>', '')
      .$if(trusted.length > 0, (qb) => qb.where(`${TABLE}.instance`, 'not in', trusted));

    const rows = await this.db
      .updateTable('user')
      .from(old.as('old'))
      .set({ profileImagePath: '', profileChangedAt: sql`now()` })
      .whereRef('user.id', '=', 'old.id')
      .returning('old.profileImagePath as path')
      .execute();
    return rows.map(({ path }) => path);
  }

  private async upsertIn(trx: Kysely<FedimmichDB>, input: ShadowUserInput): Promise<boolean> {
    const { instance, userId, name, avatar } = input;
    const handle = toHandle(input);
    const profile = avatar === 'keep' ? undefined : toProfile(instance, userId, avatar);

    // A row that does not exist yet cannot be locked, so concurrent upserts of one ID queue here instead.
    await sql`SELECT pg_advisory_xact_lock(${SHADOW_USER_LOCK}, hashtext(${userId}))`.execute(trx);

    const user = await trx
      .selectFrom('user')
      .select(['id', 'profileImagePath'])
      .where('id', '=', userId)
      .executeTakeFirst();
    const shadow = await this.get(userId, trx);

    if (user && shadow?.instance !== instance) {
      throw new ShadowUserConflictError(`User ${userId} already exists and is not a user of ${instance}`);
    }

    const email = await this.email(trx, input, handle);

    if (user) {
      const fields: Updateable<DB['user']> = { name, email };
      // With no avatar before or after, the change time is left alone so an unchanged user stays unchanged.
      if (profile && (avatar || user.profileImagePath !== '')) {
        fields.profileImagePath = profile.profileImagePath;
        fields.profileChangedAt = profile.profileChangedAt;
      }
      const result = await trx
        .updateTable('user')
        .set(fields)
        .where('id', '=', userId)
        .where(differs('user', fields))
        .executeTakeFirst();
      return result.numUpdatedRows > 0n;
    }

    const group = await trx.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
    await trx
      .insertInto('user')
      .values({
        ...(profile ?? toProfile(instance, userId)),
        name,
        email,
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
    return true;
  }

  /** The name as a slug at the instance's host, or the handle when that is empty or taken. */
  private async email(trx: Kysely<FedimmichDB>, { instance, userId, name }: ShadowUserInput, handle: string) {
    const slug = name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-|-$/g, '');
    if (slug !== '') {
      const email = `${slug}@${peerHost(instance)}.invalid`;
      const taken = await trx
        .selectFrom('user')
        .select('id')
        .where('email', '=', email)
        .where('id', '<>', userId)
        .executeTakeFirst();
      if (!taken) {
        return email;
      }
    }
    return `${handle}.invalid`;
  }
}

type Profile = { profileImagePath: string; profileChangedAt: Date };

const invalid = (what: string): never => {
  throw new InvalidShadowUserError(`Invalid shadow user: bad ${what}`);
};

const toHandle = ({ instance, userId }: ShadowUserInput): string => {
  if (!isValidPeer(instance)) {
    invalid('instance');
  }
  if (!UUID_RE.test(userId)) {
    invalid('user id');
  }
  return `${userId}@${peerHost(instance)}`;
};

const toProfile = (instance: string, userId: string, avatar?: ShadowAvatar): Profile => {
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
