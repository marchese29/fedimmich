import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, RawBuilder, SelectQueryBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType } from 'src/enum.js';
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

export type AssetValues = Omit<Insertable<DB['asset']>, 'id' | 'ownerId'>;

export type FileValues = {
  type: AssetFileType;
  isEdited: boolean;
  isProgressive: boolean;
  isTransparent: boolean;
  path: string;
};

export type ExifValues = Omit<Insertable<DB['asset_exif']>, 'assetId'>;

export type EditValues = { id: string; sequence: number; action: AssetEditAction; parameters: unknown };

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

  /** Removes the albums, their shadow assets that are in no other album, and those assets' video halves. */
  private async removeAlbums(albums: AlbumIds, trx: Trx): Promise<void> {
    // Every part of one statement sees the same snapshot, so "no other link" excludes the removed albums by ID.
    await sql`
      WITH removed AS (${albums}),
      ${orphans(sql`SELECT "assetId" FROM album_asset WHERE "albumId" IN (SELECT "albumId" FROM removed)`, sql`SELECT "albumId" FROM removed`)},
      gone AS (DELETE FROM asset WHERE id IN (SELECT id FROM doomed) OR id IN (SELECT id FROM videos))
      DELETE FROM album WHERE id IN (SELECT "albumId" FROM removed)
    `.execute(trx);
  }

  async getAsset(assetId: string, trx: Trx): Promise<{ ownerId: string } | undefined> {
    return trx.selectFrom('asset').select('ownerId').where('id', '=', assetId).executeTakeFirst();
  }

  async hasChecksum(ownerId: string, checksum: Buffer, exceptId: string, trx: Trx): Promise<boolean> {
    const row = await trx
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('checksum', '=', checksum)
      .where('libraryId', 'is', null)
      .where('id', '<>', exceptId)
      .executeTakeFirst();
    return !!row;
  }

  /** True when the asset, or a still naming it as its video, is in an album homed at `instance`, or in no album. */
  async isVouched(assetId: string, instance: string, trx: Trx): Promise<boolean> {
    const links = trx
      .selectFrom('album_asset')
      .leftJoin('fedimmich_remote_album', 'fedimmich_remote_album.albumId', 'album_asset.albumId')
      .select('fedimmich_remote_album.instance')
      .where((eb) =>
        eb.or([
          eb('album_asset.assetId', '=', assetId),
          eb('album_asset.assetId', 'in', eb.selectFrom('asset').select('id').where('livePhotoVideoId', '=', assetId)),
        ]),
      );
    const rows = await links.execute();
    return rows.length === 0 || rows.some((row) => row.instance === instance);
  }

  async insertAsset(asset: Insertable<DB['asset']>, trx: Trx): Promise<void> {
    await trx.insertInto('asset').values(asset).execute();
  }

  /** True when a column changed. */
  async updateAsset(assetId: string, asset: AssetValues, trx: Trx): Promise<boolean> {
    const result = await trx
      .updateTable('asset')
      .set(asset)
      .where('id', '=', assetId)
      .where(differs('asset', asset))
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Makes the asset's files those given; true when a row changed. */
  async writeFiles(assetId: string, files: FileValues[], trx: Trx): Promise<boolean> {
    const removed = await trx
      .deleteFrom('asset_file')
      .where('assetId', '=', assetId)
      .$if(files.length > 0, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.or(files.map(({ type, isEdited }) => eb.and([eb('type', '=', type), eb('isEdited', '=', isEdited)]))),
          ),
        ),
      )
      .executeTakeFirst();
    if (files.length === 0) {
      return removed.numDeletedRows > 0n;
    }

    const written = await trx
      .insertInto('asset_file')
      .values(files.map((file) => ({ ...file, assetId })))
      .onConflict((oc) =>
        oc
          .columns(['assetId', 'type', 'isEdited'])
          .doUpdateSet((eb) => ({
            path: eb.ref('excluded.path'),
            isProgressive: eb.ref('excluded.isProgressive'),
            isTransparent: eb.ref('excluded.isTransparent'),
          }))
          .where(
            sql<boolean>`(asset_file.path, asset_file."isProgressive", asset_file."isTransparent") IS DISTINCT FROM (excluded.path, excluded."isProgressive", excluded."isTransparent")`,
          ),
      )
      .returning('id')
      .execute();
    return removed.numDeletedRows > 0n || written.length > 0;
  }

  /** Makes the asset's EXIF row the one given, or none; true when it changed. */
  async writeExif(assetId: string, exif: ExifValues | null, trx: Trx): Promise<boolean> {
    if (!exif) {
      const result = await trx.deleteFrom('asset_exif').where('assetId', '=', assetId).executeTakeFirst();
      return result.numDeletedRows > 0n;
    }
    const columns = Object.keys(exif) as (keyof ExifValues)[];
    const excluded = columns.map((column) => sql.ref(`excluded.${column}`));
    const rows = await trx
      .insertInto('asset_exif')
      .values({ ...exif, assetId })
      .onConflict((oc) =>
        oc
          .column('assetId')
          .doUpdateSet(Object.fromEntries(columns.map((column, i) => [column, excluded[i]])))
          .where(
            sql<boolean>`(${sql.join(columns.map((column) => sql.ref(`asset_exif.${column}`)))}) IS DISTINCT FROM (${sql.join(excluded)})`,
          ),
      )
      .returning('assetId')
      .execute();
    return rows.length > 0;
  }

  /** Replaces the asset's edits when they differ; an edit ID held by another asset is left to it. */
  async writeEdits(assetId: string, edits: EditValues[], trx: Trx): Promise<boolean> {
    const wanted = JSON.stringify(edits.toSorted((a, b) => a.sequence - b.sequence));
    const { rows } = await sql<{ differs: boolean }>`
      SELECT coalesce(
        (SELECT jsonb_agg(jsonb_build_object('id', id, 'sequence', sequence, 'action', action, 'parameters', parameters) ORDER BY sequence)
         FROM asset_edit WHERE "assetId" = ${assetId}),
        '[]'::jsonb
      ) IS DISTINCT FROM ${wanted}::text::jsonb AS differs
    `.execute(trx);
    if (!rows[0].differs) {
      return false;
    }

    await trx.deleteFrom('asset_edit').where('assetId', '=', assetId).execute();
    if (edits.length > 0) {
      await trx
        .insertInto('asset_edit')
        .values(edits.map((edit) => ({ ...edit, assetId, parameters: edit.parameters as never })))
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
    }
    return true;
  }

  /** True when the link was created. */
  async link(albumId: string, assetId: string, trx: Trx): Promise<boolean> {
    const row = await trx
      .insertInto('album_asset')
      .values({ albumId, assetId })
      .onConflict((oc) => oc.columns(['albumId', 'assetId']).doNothing())
      .returning('assetId')
      .executeTakeFirst();
    return !!row;
  }

  /** Removes the link, then the asset and its video half if they are shadow assets left in no album. */
  async unlink(albumId: string, assetId: string, trx: Trx): Promise<boolean> {
    const result = await trx
      .deleteFrom('album_asset')
      .where('albumId', '=', albumId)
      .where('assetId', '=', assetId)
      .executeTakeFirst();
    if (result.numDeletedRows === 0n) {
      return false;
    }
    await sql`
      WITH ${orphans(sql`SELECT ${assetId}::uuid`, sql`SELECT NULL::uuid WHERE false`)}
      DELETE FROM asset WHERE id IN (SELECT id FROM doomed) OR id IN (SELECT id FROM videos)
    `.execute(trx);
    return true;
  }
}

/**
`doomed`: the candidate assets owned by a shadow user and in no album outside `removed`.
`videos`: their video halves owned by a shadow user, named by no other still and in no such album.
*/
const orphans = (candidates: RawBuilder<unknown>, removed: RawBuilder<unknown>) => sql`
  doomed AS (
    SELECT a.id, a."livePhotoVideoId" FROM asset a
    WHERE a.id IN (${candidates})
      AND a."ownerId" IN (SELECT "userId" FROM fedimmich_shadow_user)
      AND NOT EXISTS (SELECT FROM album_asset l WHERE l."assetId" = a.id AND l."albumId" NOT IN (${removed}))
  ),
  videos AS (
    SELECT v.id FROM asset v
    WHERE v.id IN (SELECT "livePhotoVideoId" FROM doomed)
      AND v."ownerId" IN (SELECT "userId" FROM fedimmich_shadow_user)
      AND NOT EXISTS (SELECT FROM asset s WHERE s."livePhotoVideoId" = v.id AND s.id NOT IN (SELECT id FROM doomed))
      AND NOT EXISTS (SELECT FROM album_asset l WHERE l."assetId" = v.id AND l."albumId" NOT IN (${removed}))
  )`;
