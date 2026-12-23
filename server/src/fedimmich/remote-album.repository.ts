import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { isChanged } from 'src/fedimmich/compare.js';
import { RemoteRef } from 'src/fedimmich/peer-sync-base.js';
import { inTransaction } from 'src/fedimmich/transaction.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_album';

type Tables = {
  [TABLE]: { albumId: string; home: string; remoteId: string };
};

type ShadowUserTables = { fedimmich_shadow_user: { userId: string } };

/** An album as its home sends it; `remoteId` is the album's ID there, `ownerId` the owner's local ID. */
export type RemoteAlbumInput = {
  remoteId: string;
  ownerId: string;
  albumName: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  albumThumbnailAssetId: string | null;
  isActivityEnabled: boolean;
  order: AssetOrder;
};

/** A remote album as this instance has it, with its owner's local ID. */
export type RemoteAlbum = {
  id: string;
  ownerId: string;
  albumName: string;
  description: string | null;
  createdAt: Date;
  albumThumbnailAssetId: string | null;
  isActivityEnabled: boolean;
  order: AssetOrder;
};

/** Albums whose home is another instance, keyed by home and the album's ID there. */
@Injectable()
export class RemoteAlbumRepository {
  /** The album of `home` with this remote ID, with its owner. */
  async find(trx: Kysely<DB>, home: string, remoteId: string): Promise<RemoteAlbum | undefined> {
    return trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .innerJoin('album', 'album.id', `${TABLE}.albumId`)
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.role', '=', AlbumUserRole.Owner),
      )
      .select([
        'album.id',
        'album_user.userId as ownerId',
        'album.albumName',
        'album.description',
        'album.createdAt',
        'album.albumThumbnailAssetId',
        'album.isActivityEnabled',
        'album.order',
      ])
      .where(`${TABLE}.home`, '=', home)
      .where(`${TABLE}.remoteId`, '=', remoteId)
      .executeTakeFirst();
  }

  /** The local ID of each album of `home` among `remoteIds`, by remote ID. */
  async localIdsOf(trx: Kysely<DB>, home: string, remoteIds: string[]): Promise<Map<string, string>> {
    if (remoteIds.length === 0) {
      return new Map();
    }
    const rows = await trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(['remoteId', 'albumId'])
      .where('home', '=', home)
      .where('remoteId', 'in', remoteIds)
      .execute();
    return new Map(rows.map(({ remoteId, albumId }) => [remoteId, albumId]));
  }

  /** The home of the album and its ID there; nothing when this instance is its home. */
  async getHome(db: Kysely<DB>, albumId: string): Promise<RemoteRef | undefined> {
    return db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(['home as instance', 'remoteId'])
      .where('albumId', '=', albumId)
      .executeTakeFirst();
  }

  /** The album's members that are not shadow users. */
  async getLocalMemberIds(db: Kysely<DB>, albumId: string): Promise<string[]> {
    const rows = await db
      .withTables<ShadowUserTables>()
      .selectFrom('album_user')
      .select('album_user.userId')
      .where('album_user.albumId', '=', albumId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('fedimmich_shadow_user')
              .select('fedimmich_shadow_user.userId')
              .whereRef('fedimmich_shadow_user.userId', '=', 'album_user.userId'),
          ),
        ),
      )
      .execute();
    return rows.map(({ userId }) => userId);
  }

  /** True when `albumId` is an album whose home is this instance. */
  async isLocal(trx: Kysely<DB>, albumId: string): Promise<boolean> {
    const row = await trx
      .withTables<Tables>()
      .selectFrom('album')
      .leftJoin(TABLE, `${TABLE}.albumId`, 'album.id')
      .select('album.id')
      .where('album.id', '=', albumId)
      .where(`${TABLE}.albumId`, 'is', null)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** True when the activity is one of the album's. */
  async hasActivity(trx: Kysely<DB>, albumId: string, activityId: string): Promise<boolean> {
    const row = await trx
      .selectFrom('activity')
      .select('activity.id')
      .where('activity.id', '=', activityId)
      .where('activity.albumId', '=', albumId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** True when the asset is in an album whose home is another instance. */
  async anyHoldsAsset(db: Kysely<DB>, assetId: string): Promise<boolean> {
    const row = await db
      .withTables<Tables>()
      .selectFrom('album_asset')
      .innerJoin(TABLE, `${TABLE}.albumId`, 'album_asset.albumId')
      .select('album_asset.albumId')
      .where('album_asset.assetId', '=', assetId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Creates the album, and returns its local ID. */
  async create(trx: Kysely<DB>, home: string, input: RemoteAlbumInput): Promise<string> {
    const db = inTransaction<Tables>(trx, 'A remote album');
    const { remoteId, ownerId, ...fields } = input;
    const { id } = await new AlbumRepository(trx).create(
      fields,
      [],
      [{ userId: ownerId, role: AlbumUserRole.Owner }],
      ownerId,
    );
    await db.insertInto(TABLE).values({ albumId: id, home, remoteId }).execute();
    return id;
  }

  /** A change to `updatedAt` alone is not written. */
  async update(trx: Kysely<DB>, album: RemoteAlbum, input: RemoteAlbumInput): Promise<void> {
    inTransaction(trx, 'A remote album');
    const { remoteId: _remoteId, ownerId, updatedAt: _updatedAt, ...fields } = input;
    if (isChanged<typeof fields>(album, fields)) {
      await new AlbumRepository(trx).update(album.id, fields, ownerId);
    }
  }

  /** The albums whose home is not in `trusted`. */
  async getUnlisted(db: Kysely<DB>, trusted: string[]): Promise<string[]> {
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select('albumId')
      .where('home', '<>', sql<string>`all(${trusted})`)
      .execute();
    return rows.map(({ albumId }) => albumId);
  }

  /** True when the user was not yet a member. */
  async addMember(
    trx: Kysely<DB>,
    album: Pick<RemoteAlbum, 'id'>,
    userId: string,
    role: AlbumUserRole,
  ): Promise<boolean> {
    return new AlbumUserRepository(inTransaction(trx, 'A remote album member')).upsert({
      albumId: album.id,
      userId,
      role,
    });
  }

  /** Adds the users who are not yet members, and returns their IDs. A member's role is left as it is. */
  async addNewMembers(
    db: Kysely<DB>,
    albumId: string,
    members: { userId: string; role: AlbumUserRole }[],
  ): Promise<string[]> {
    if (members.length === 0) {
      return [];
    }
    const rows = await db
      .insertInto('album_user')
      .values(members.map(({ userId, role }) => ({ albumId, userId, role })))
      .onConflict((oc) => oc.columns(['albumId', 'userId']).doNothing())
      .returning('userId')
      .execute();
    return rows.map(({ userId }) => userId);
  }

  async removeMember(trx: Kysely<DB>, albumId: string, userId: string): Promise<void> {
    await new AlbumUserRepository(inTransaction(trx, 'A remote album member')).delete({ albumId, userId });
  }

  /** Foreign keys remove its members, links and remote album row. */
  async delete(trx: Kysely<DB>, albumId: string): Promise<void> {
    await new AlbumRepository(inTransaction(trx, 'A remote album')).delete(albumId);
  }
}
