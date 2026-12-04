import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { columns } from 'src/database.js';
import { buildRemoteUri, isValidPeer, peerHost } from 'src/fedimmich/uri.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_shadow_user';

type Tables = {
  [TABLE]: { userId: string; instance: string; handle: string };
};

type FedimmichDB = Kysely<DB & Tables>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MAX_SLUG_LENGTH = 64;

/** First key of a two-key advisory lock, so it cannot meet Immich's one-key `DatabaseLock` values. */
export const SHADOW_USER_LOCK = 73_431_002;

export type ShadowUser = { userId: string; instance: string; handle: string };

export type ShadowUserInput = {
  instance: string;
  userId: string;
  name: string;
  avatar?: { changedAt: Date; extension: string };
  deletedAt?: Date | null;
};

export class InvalidShadowUserError extends Error {}

export class ShadowUserConflictError extends Error {}

/** Lower case, each run of characters other than ASCII letters and digits as one hyphen, trimmed, cut to 64. */
export const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '');

@Injectable()
export class ShadowUserRepository {
  private db: FedimmichDB;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  get(userId: string, trx?: Kysely<DB>): Promise<ShadowUser | undefined> {
    const db = trx ? trx.withTables<Tables>() : this.db;
    return db.selectFrom(TABLE).selectAll().where('userId', '=', userId).executeTakeFirst();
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

  /** Runs in `trx` when given, else in a transaction of its own. */
  async upsert(input: ShadowUserInput, trx?: Kysely<DB>): Promise<void> {
    validate(input);
    await (trx
      ? this.write(trx.withTables<Tables>(), input)
      : this.db.transaction().execute((t) => this.write(t, input)));
  }

  /** Deletes the user when it is a shadow user of `instance`. */
  async delete(userId: string, instance: string, trx: Kysely<DB>): Promise<boolean> {
    const result = await trx
      .withTables<Tables>()
      .deleteFrom('user')
      .where('id', '=', userId)
      .where(({ exists, selectFrom }) =>
        exists(selectFrom(TABLE).select('userId').where('userId', '=', userId).where('instance', '=', instance)),
      )
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  private async write(trx: FedimmichDB, input: ShadowUserInput) {
    const { instance, userId, name } = input;
    const handle = `${userId}@${peerHost(instance)}`;

    // A row that does not exist yet cannot be locked, so concurrent upserts of one ID queue here instead.
    await sql`SELECT pg_advisory_xact_lock(${SHADOW_USER_LOCK}, hashtext(${userId}))`.execute(trx);

    const user = await trx
      .selectFrom('user')
      .select(['name', 'email', 'profileImagePath', 'profileChangedAt', 'deletedAt'])
      .where('id', '=', userId)
      .executeTakeFirst();
    const shadow = await trx.selectFrom(TABLE).select('instance').where('userId', '=', userId).executeTakeFirst();

    if (user && shadow?.instance !== instance) {
      throw new ShadowUserConflictError(`User ${userId} already exists and is not a user of ${instance}`);
    }

    const fields = {
      name,
      email: await chooseEmail(trx, input, handle),
      deletedAt: input.deletedAt ?? null,
      ...toProfile(input, user?.profileImagePath),
    };

    if (user) {
      if (!isChanged(user, fields)) {
        return;
      }
      await trx.updateTable('user').set(fields).where('id', '=', userId).execute();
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
  }
}

type Profile = { profileImagePath: string; profileChangedAt?: Date };

type Fields = Profile & { name: string; email: string; deletedAt: Date | null };

const invalid = (what: string): never => {
  throw new InvalidShadowUserError(`Invalid shadow user: bad ${what}`);
};

const validate = ({ instance, userId }: ShadowUserInput) => {
  if (!isValidPeer(instance)) {
    invalid('instance');
  }
  if (!UUID_RE.test(userId)) {
    invalid('user id');
  }
};

const chooseEmail = async (trx: FedimmichDB, { instance, userId, name }: ShadowUserInput, handle: string) => {
  const slug = slugify(name);
  if (slug) {
    const email = `${slug}@${peerHost(instance)}.invalid`;
    const holder = await trx
      .selectFrom('user')
      .select('id')
      .where('email', '=', email)
      .where('id', '!=', userId)
      .executeTakeFirst();
    if (!holder) {
      return email;
    }
  }
  return `${handle}.invalid`;
};

/** `profileChangedAt` is left out when nothing about the avatar changes. */
const toProfile = ({ instance, userId, avatar }: ShadowUserInput, currentPath?: string): Profile => {
  if (!avatar) {
    return currentPath ? { profileImagePath: '', profileChangedAt: new Date() } : { profileImagePath: '' };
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

const sameTime = (a: Date | null, b: Date | null) => a?.getTime() === b?.getTime();

const isChanged = (user: Omit<Fields, 'profileChangedAt'> & { profileChangedAt: Date }, fields: Fields) =>
  user.name !== fields.name ||
  user.email !== fields.email ||
  user.profileImagePath !== fields.profileImagePath ||
  (fields.profileChangedAt !== undefined && !sameTime(user.profileChangedAt, fields.profileChangedAt)) ||
  !sameTime(user.deletedAt, fields.deletedAt);
