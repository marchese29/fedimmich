import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, SelectQueryBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumUserRole } from 'src/enum.js';
import { differs } from 'src/fedimmich/distinct.js';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { DB } from 'src/schema/index.js';

/** First key of a two-key advisory lock; the second is always 0. */
export const PEER_APPLY_LOCK = 73_431_003;

export type Trx = Kysely<FedimmichDB>;

/** A user row: `instance` is null for a local user. */
export type UserOrigin = { instance: string | null };

export type AlbumValues = Pick<
  Insertable<DB['album']>,
  'albumName' | 'description' | 'createdAt' | 'albumThumbnailAssetId' | 'isActivityEnabled' | 'order'
>;

type AlbumIds = SelectQueryBuilder<FedimmichDB, any, { albumId: string }>;

@Injectable()
export class PeerApplyRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** Runs `fn` in one transaction, holding a lock that admits one batch at a time across the cluster. */
  batch<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${PEER_APPLY_LOCK}, 0)`.execute(trx);
      return fn(trx);
    });
  }

  async savepoint<T>(trx: Trx, fn: () => Promise<T>, recover: (error: unknown) => T | undefined): Promise<T> {
    await sql`SAVEPOINT peer_line`.execute(trx);
    try {
      const result = await fn();
      await sql`RELEASE SAVEPOINT peer_line`.execute(trx);
      return result;
    } catch (error) {
      const recovered = recover(error);
      if (recovered === undefined) {
        throw error;
      }
      await sql`ROLLBACK TO SAVEPOINT peer_line`.execute(trx);
      await sql`RELEASE SAVEPOINT peer_line`.execute(trx);
      return recovered;
    }
  }

  async getUser(userId: string, trx: Trx): Promise<UserOrigin | undefined> {
    return trx
      .selectFrom('user')
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'user.id')
      .select('fedimmich_shadow_user.instance')
      .where('user.id', '=', userId)
      .executeTakeFirst();
  }

  async albumExists(albumId: string, trx: Trx): Promise<boolean> {
    return !!(await trx.selectFrom('album').select('id').where('id', '=', albumId).executeTakeFirst());
  }

  async assetExists(assetId: string, trx: Trx): Promise<boolean> {
    return !!(await trx.selectFrom('asset').select('id').where('id', '=', assetId).executeTakeFirst());
  }

  async insertAlbum(album: AlbumValues & { id: string }, trx: Trx): Promise<void> {
    await trx.insertInto('album').values(album).execute();
  }

  /** True when a column changed. */
  async updateAlbum(albumId: string, album: AlbumValues, trx: Trx): Promise<boolean> {
    const result = await trx
      .updateTable('album')
      .set(album)
      .where('id', '=', albumId)
      .where(differs('album', album))
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  async getRole(albumId: string, userId: string, trx: Trx): Promise<AlbumUserRole | undefined> {
    const row = await trx
      .selectFrom('album_user')
      .select('role')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row?.role;
  }

  async hasOtherOwner(albumId: string, userId: string, trx: Trx): Promise<boolean> {
    const row = await trx
      .selectFrom('album_user')
      .select('userId')
      .where('albumId', '=', albumId)
      .where('userId', '<>', userId)
      .where('role', '=', AlbumUserRole.Owner)
      .executeTakeFirst();
    return !!row;
  }

  /** True when the row was created or its role changed. */
  async upsertMember(albumId: string, userId: string, role: AlbumUserRole, trx: Trx): Promise<boolean> {
    const row = await trx
      .insertInto('album_user')
      .values({ albumId, userId, role })
      .onConflict((oc) =>
        oc.columns(['albumId', 'userId']).doUpdateSet({ role }).where('album_user.role', 'is distinct from', role),
      )
      .returning('albumId')
      .executeTakeFirst();
    return !!row;
  }

  async deleteMember(albumId: string, userId: string, trx: Trx): Promise<void> {
    await trx.deleteFrom('album_user').where('albumId', '=', albumId).where('userId', '=', userId).execute();
  }

  async hasLocalMember(albumId: string, trx: Trx): Promise<boolean> {
    const row = await trx
      .selectFrom('album_user')
      .select('userId')
      .where('albumId', '=', albumId)
      .where('userId', 'not in', trx.selectFrom('fedimmich_shadow_user').select('userId'))
      .executeTakeFirst();
    return !!row;
  }

  removeAlbum(albumId: string, trx: Trx): Promise<void> {
    return this.removeAlbums(
      trx.selectFrom('fedimmich_remote_album').select('albumId').where('albumId', '=', albumId),
      trx,
    );
  }

  /** Removes the albums homed at `instance` that the user owns. */
  removeOwnedAlbums(userId: string, instance: string, trx: Trx): Promise<void> {
    return this.removeAlbums(
      trx
        .selectFrom('fedimmich_remote_album')
        .innerJoin('album_user', 'album_user.albumId', 'fedimmich_remote_album.albumId')
        .select('fedimmich_remote_album.albumId')
        .where('fedimmich_remote_album.instance', '=', instance)
        .where('album_user.userId', '=', userId)
        .where('album_user.role', '=', AlbumUserRole.Owner),
      trx,
    );
  }

  private async removeAlbums(albums: AlbumIds, trx: Trx): Promise<void> {
    await trx.deleteFrom('album').where('id', 'in', albums).execute();
  }
}
