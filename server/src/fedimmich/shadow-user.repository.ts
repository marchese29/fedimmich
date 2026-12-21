import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AuthUser, User, columns } from 'src/database.js';
import { fedimmichSettings, isThisInstance, thisInstanceName } from 'src/fedimmich/config.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { inTransaction } from 'src/fedimmich/transaction.js';
import { buildRemoteUri, isValidPeer, peerHost } from 'src/fedimmich/uri.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_shadow_user';

type Tables = {
  [TABLE]: { userId: string; instance: string; remoteId: string; handle: string };
};

type FedimmichDB = Kysely<DB & Tables>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MAX_SLUG_LENGTH = 64;

/** First key of a two-key advisory lock, so it cannot meet Immich's one-key `DatabaseLock` values. */
export const SHADOW_USER_LOCK = 73_431_002;

/** `userId` is the local `user.id`; `remoteId` is the user's ID on `instance`. */
export type ShadowUser = { userId: string; instance: string; remoteId: string; handle: string };

/** A shadow user's `user` row: its local ID and the fields a write compares. */
export type ShadowUserRecord = {
  id: string;
  name: string;
  email: string;
  profileImagePath: string;
  profileChangedAt: Date;
  deletedAt: Date | null;
};

/** A user as other instances name them: their ID on their own instance. */
export type UserOrigin = { userId: string; instance: string };

const originKey = ({ instance, userId }: UserOrigin) =>
  JSON.stringify([isThisInstance(instance) ? thisInstanceName() : instance, userId]);

/** The local users a lookup found, read by each user's origin. */
export class LocalUsers {
  constructor(private readonly found: Map<string, User>) {}

  get(origin: UserOrigin): User | undefined {
    return this.found.get(originKey(origin));
  }
}

export type ShadowUserInput = {
  instance: string;
  remoteId: string;
  name: string;
  avatar?: { changedAt: Date; extension: string };
  deletedAt?: Date | null;
};

export class InvalidShadowUserError extends Error {}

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

  get(userId: string): Promise<ShadowUser | undefined> {
    return this.db.selectFrom(TABLE).selectAll().where('userId', '=', userId).executeTakeFirst();
  }

  find(trx: Kysely<DB>, instance: string, remoteId: string): Promise<ShadowUser | undefined> {
    return trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .selectAll()
      .where('instance', '=', instance)
      .where('remoteId', '=', remoteId)
      .executeTakeFirst();
  }

  /** The user's instance and ID there. A user with no shadow row is this instance's own. */
  async originOf(userId: string): Promise<UserOrigin> {
    const shadow = await this.get(userId);
    return shadow ? { userId: shadow.remoteId, instance: shadow.instance } : { userId, instance: thisInstanceName() };
  }

  /** Each user's instance and ID there, in one query. A user with no shadow row is this instance's own. */
  async originsOf(userIds: string[]): Promise<Map<string, UserOrigin>> {
    const origins = new Map<string, UserOrigin>(
      userIds.map((userId) => [userId, { userId, instance: thisInstanceName() }]),
    );
    if (userIds.length === 0) {
      return origins;
    }
    const shadows = await this.db
      .selectFrom(TABLE)
      .select(['userId', 'instance', 'remoteId'])
      .where('userId', '=', sql<string>`any(${userIds})`)
      .execute();
    for (const { userId, instance, remoteId } of shadows) {
      origins.set(userId, { userId: remoteId, instance });
    }
    return origins;
  }

  /** The local user a user ID names: for this instance, one of its own users; otherwise the shadow user of `instance`. */
  async findUser(
    trx: Kysely<DB>,
    { instance, userId }: { instance: string; userId: string },
  ): Promise<{ userId: string; isLocal: boolean } | undefined> {
    const db = trx.withTables<Tables>();
    if (isThisInstance(instance)) {
      const row = await db
        .selectFrom('user')
        .leftJoin(TABLE, `${TABLE}.userId`, 'user.id')
        .select('user.id')
        .where('user.id', '=', userId)
        .where(`${TABLE}.userId`, 'is', null)
        .executeTakeFirst();
      return row && { userId: row.id, isLocal: true };
    }
    const shadow = await db
      .selectFrom(TABLE)
      .select('userId')
      .where('instance', '=', instance)
      .where('remoteId', '=', userId)
      .executeTakeFirst();
    return shadow && { userId: shadow.userId, isLocal: false };
  }

  /** The users `origins` name that this instance has: its own users, and shadow users. One query. */
  async findUsers(origins: UserOrigin[]): Promise<LocalUsers> {
    const distinct = new Map(origins.map((origin) => [originKey(origin), origin])).values().toArray();
    const own = distinct.filter(({ instance }) => isThisInstance(instance)).map(({ userId }) => userId);
    const shadows = distinct
      .filter(({ instance }) => !isThisInstance(instance))
      .map(({ instance, userId }) => ({ instance, remoteId: userId }));
    if (own.length === 0 && shadows.length === 0) {
      return new LocalUsers(new Map());
    }

    // A union rather than a join with `or`, so each half keeps its index.
    const rows = await this.db
      .selectFrom(TABLE)
      .innerJoin('user', 'user.id', `${TABLE}.userId`)
      .select([...columns.userPrefix, `${TABLE}.instance`, `${TABLE}.remoteId`])
      .where('user.deletedAt', 'is', null)
      .where(({ eb, refTuple, tuple, lit }) =>
        shadows.length === 0
          ? lit(false)
          : eb(
              refTuple(`${TABLE}.instance`, `${TABLE}.remoteId`),
              'in',
              shadows.map(({ instance, remoteId }) => tuple(instance, remoteId)),
            ),
      )
      .unionAll((eb) =>
        eb
          .selectFrom('user')
          .leftJoin(TABLE, `${TABLE}.userId`, 'user.id')
          .select([
            ...columns.userPrefix,
            sql<string>`cast(${thisInstanceName()} as text)`.as('instance'),
            'user.id as remoteId',
          ])
          .where('user.deletedAt', 'is', null)
          .where((eb) => (own.length === 0 ? eb.lit(false) : eb('user.id', 'in', own)))
          .where(`${TABLE}.userId`, 'is', null),
      )
      .execute();

    return new LocalUsers(
      new Map(rows.map(({ instance, remoteId, ...user }) => [originKey({ instance, userId: remoteId }), user as User])),
    );
  }

  /** The shadow user of `instance` with this remote ID, as the user a request acts as, with when it was deleted. */
  async findAuthUser(
    trx: Kysely<DB>,
    instance: string,
    remoteId: string,
  ): Promise<{ user: AuthUser; deletedAt: Date | null } | undefined> {
    const row = await trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .innerJoin('user', 'user.id', `${TABLE}.userId`)
      .select(columns.authUser)
      .select('user.deletedAt')
      .where(`${TABLE}.instance`, '=', instance)
      .where(`${TABLE}.remoteId`, '=', remoteId)
      .executeTakeFirst();
    if (!row) {
      return;
    }
    const { deletedAt, ...user } = row;
    return { user, deletedAt };
  }

  /** The IDs in `userIds` that are not shadow users. */
  async localIds(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) {
      return [];
    }
    const shadows = await this.db.selectFrom(TABLE).select('userId').where('userId', 'in', userIds).execute();
    const shadowIds = new Set(shadows.map(({ userId }) => userId));
    return userIds.filter((userId) => !shadowIds.has(userId));
  }

  async isShadow(userId: string): Promise<boolean> {
    return (await this.get(userId)) !== undefined;
  }

  /** True when any of the users is a shadow user of an instance that is not on the trusted-instance list. */
  async hasIndirect(userIds: string[]): Promise<boolean> {
    if (userIds.length === 0) {
      return false;
    }
    const { trustedInstances } = fedimmichSettings();
    const row = await this.db
      .selectFrom(TABLE)
      .select('userId')
      .where('userId', '=', sql<string>`any(${userIds})`)
      .where('instance', '<>', sql<string>`all(${trustedInstances})`)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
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

  /**
  The shadow user of `instance` with this remote ID, with the fields of its user that a write compares.
  Takes the lock that serialises writes of one user, so the caller creates or updates it without a race.
  */
  async findForWrite(trx: Kysely<DB>, instance: string, remoteId: string): Promise<ShadowUserRecord | undefined> {
    const db = inTransaction<Tables>(trx, 'A shadow user');
    validate({ instance, remoteId });

    // A row that does not exist yet cannot be locked, so concurrent writes of one user queue here instead.
    await sql`SELECT pg_advisory_xact_lock(${SHADOW_USER_LOCK}, hashtext(${`${instance} ${remoteId}`}))`.execute(db);

    return db
      .selectFrom(TABLE)
      .innerJoin('user', 'user.id', `${TABLE}.userId`)
      .select([
        'user.id',
        'user.name',
        'user.email',
        'user.profileImagePath',
        'user.profileChangedAt',
        'user.deletedAt',
      ])
      .where(`${TABLE}.instance`, '=', instance)
      .where(`${TABLE}.remoteId`, '=', remoteId)
      .executeTakeFirst();
  }

  /** Creates the shadow user, and returns its local user ID. */
  async create(trx: Kysely<DB>, input: ShadowUserInput): Promise<string> {
    const db = inTransaction<Tables>(trx, 'A shadow user');
    validate(input);
    const { instance, remoteId } = input;
    const handle = `${remoteId}@${peerHost(instance)}`;

    const group = await new ClusterGroupRepository(db).create();
    const { id } = await new UserRepository(db).create({
      ...(await toFields(db, input, handle)),
      password: null,
      oauthId: null,
      pinCode: null,
      storageLabel: null,
      isAdmin: false,
      shouldChangePassword: false,
      clusterGroupId: group.id,
    });
    await db.insertInto(TABLE).values({ userId: id, instance, remoteId, handle }).execute();
    return id;
  }

  /** Writes the user's fields that changed, and returns its local user ID. */
  async update(trx: Kysely<DB>, shadow: ShadowUserRecord, input: ShadowUserInput): Promise<string> {
    const db = inTransaction<Tables>(trx, 'A shadow user');
    validate(input);
    const handle = `${input.remoteId}@${peerHost(input.instance)}`;
    const fields = await toFields(db, input, handle, shadow);
    if (isChanged(shadow, fields)) {
      await new UserRepository(db).updateWithDeleted(shadow.id, fields);
    }
    return shadow.id;
  }

  /** Deletes the shadow user of `instance` with this remote ID, if there is one. */
  async delete(trx: Kysely<DB>, instance: string, remoteId: string): Promise<boolean> {
    const db = inTransaction(trx, 'A shadow user delete');
    const shadow = await this.find(db, instance, remoteId);
    if (!shadow) {
      return false;
    }
    // Locked first, so an asset added meanwhile cannot be deleted with its origin row unmarked.
    await db.selectFrom('user').select('id').where('id', '=', shadow.userId).forUpdate().execute();
    await new RemoteAssetRepository().markDeletedOfOwner(db, shadow.userId);
    await new UserRepository(db).delete({ id: shadow.userId }, true);
    return true;
  }

  /** Hard-deletes up to `limit` shadow users of instances not in `trusted` that are in no album and own no asset, and returns their avatar paths. */
  async deleteUnusedOfUnlisted(trusted: string[], limit: number): Promise<string[]> {
    const rows = await this.db
      .deleteFrom('user')
      .where('user.id', 'in', (eb) =>
        eb
          .selectFrom(TABLE)
          .select(`${TABLE}.userId`)
          .where(`${TABLE}.instance`, '<>', sql<string>`all(${trusted})`)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('album_user')
                  .select('album_user.userId')
                  .whereRef('album_user.userId', '=', `${TABLE}.userId`),
              ),
            ),
          )
          .where((eb) =>
            eb.not(
              eb.exists(eb.selectFrom('asset').select('asset.id').whereRef('asset.ownerId', '=', `${TABLE}.userId`)),
            ),
          )
          .limit(limit),
      )
      .returning('profileImagePath')
      .execute();
    return rows.map(({ profileImagePath }) => profileImagePath);
  }

  /** Empties the avatar of every shadow user of an instance not in `trusted`, and returns the old paths. */
  async clearAvatarsOfUnlisted(trusted: string[]): Promise<string[]> {
    const rows = await this.db
      .with('old', (db) =>
        db
          .selectFrom('user')
          .innerJoin(TABLE, `${TABLE}.userId`, 'user.id')
          .select(['user.id', 'user.profileImagePath as path'])
          .where(`${TABLE}.instance`, '<>', sql<string>`all(${trusted})`)
          .where('user.profileImagePath', '<>', ''),
      )
      .updateTable('user')
      .from('old')
      .set({ profileImagePath: '', profileChangedAt: sql`now()` })
      .whereRef('user.id', '=', 'old.id')
      .returning('old.path')
      .execute();
    return rows.map(({ path }) => path);
  }
}

type Profile = { profileImagePath: string; profileChangedAt?: Date };

type Fields = Profile & { name: string; email: string; deletedAt: Date | null };

const invalid = (what: string): never => {
  throw new InvalidShadowUserError(`Invalid shadow user: bad ${what}`);
};

const validate = ({ instance, remoteId }: Pick<ShadowUserInput, 'instance' | 'remoteId'>) => {
  if (!isValidPeer(instance)) {
    invalid('instance');
  }
  if (!UUID_RE.test(remoteId)) {
    invalid('remote id');
  }
};

const chooseEmail = async (trx: FedimmichDB, { instance, name }: ShadowUserInput, handle: string, userId?: string) => {
  const slug = slugify(name);
  if (slug) {
    const email = `${slug}@${peerHost(instance)}.invalid`;
    const holder = await trx
      .selectFrom('user')
      .select('id')
      .where('email', '=', email)
      .$if(userId !== undefined, (qb) => qb.where('id', '!=', userId!))
      .executeTakeFirst();
    if (!holder) {
      return email;
    }
  }
  return `${handle}.invalid`;
};

const toFields = async (
  trx: FedimmichDB,
  input: ShadowUserInput,
  handle: string,
  shadow?: ShadowUserRecord,
): Promise<Fields> => ({
  name: input.name,
  email: await chooseEmail(trx, input, handle, shadow?.id),
  deletedAt: input.deletedAt ?? null,
  ...toProfile(input, shadow?.profileImagePath),
});

/** `profileChangedAt` is left out when nothing about the avatar changes. */
const toProfile = ({ instance, remoteId, avatar }: ShadowUserInput, currentPath?: string): Profile => {
  if (!avatar) {
    return currentPath ? { profileImagePath: '', profileChangedAt: new Date() } : { profileImagePath: '' };
  }
  return {
    profileImagePath: buildRemoteUri({
      kind: 'avatar',
      peer: instance,
      userId: remoteId,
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
