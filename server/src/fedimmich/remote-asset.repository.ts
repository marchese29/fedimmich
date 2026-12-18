import { Injectable } from '@nestjs/common';
import { ExpressionBuilder, Insertable, Kysely, sql } from 'kysely';
import { createHash } from 'node:crypto';
import { ChecksumAlgorithm } from 'src/enum.js';
import { isThisInstance, thisInstanceName } from 'src/fedimmich/config.js';
import { notRemote } from 'src/fedimmich/not-remote.js';
import { RemoteRef } from 'src/fedimmich/peer-sync-base.js';
import { inTransaction } from 'src/fedimmich/transaction.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_asset';
const REMOTE_ALBUM = 'fedimmich_remote_album';

type Tables = {
  [TABLE]: { assetId: string; instance: string; remoteId: string; lineHash: string };
  [REMOTE_ALBUM]: { albumId: string; home: string; remoteId: string };
};

/** An asset as other instances name it: its ID on the instance holding its original. */
export type AssetOrigin = { assetId: string; assetInstance: string };

/** An asset as its owner's instance sends it, with local IDs filled in. `remoteId` is its ID on `instance`. */
export type RemoteAssetInput = {
  instance: string;
  remoteId: string;
  row: Insertable<DB['asset']>;
  exif: Omit<Insertable<DB['asset_exif']>, 'assetId'> | null;
  files: Omit<Insertable<DB['asset_file']>, 'assetId'>[];
  edits: Omit<Insertable<DB['asset_edit']>, 'assetId'>[];
};

const holdsAsset = (eb: ExpressionBuilder<DB, 'album_asset'>, localId: string) =>
  eb.or([
    eb('album_asset.assetId', '=', localId),
    eb(
      'album_asset.assetId',
      'in',
      eb.selectFrom('asset').select('asset.id').where('asset.livePhotoVideoId', '=', localId),
    ),
  ]);

const hashOf = (input: RemoteAssetInput) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

/** Assets whose owner is a user of another instance, keyed by that instance and the asset's ID there. */
@Injectable()
export class RemoteAssetRepository {
  async find(trx: Kysely<DB>, instance: string, remoteId: string): Promise<string | undefined> {
    const row = await trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select('assetId')
      .where('instance', '=', instance)
      .where('remoteId', '=', remoteId)
      .executeTakeFirst();
    return row?.assetId;
  }

  /** The local IDs of the assets in `refs` this instance has: this instance's own, and remote assets. */
  async localIdsOf(db: Kysely<DB>, refs: RemoteRef[]): Promise<string[]> {
    if (refs.length === 0) {
      return [];
    }
    const own = refs.filter(({ instance }) => isThisInstance(instance)).map(({ remoteId }) => remoteId);
    const remote = refs.filter(({ instance }) => !isThisInstance(instance));

    // A union rather than a join with `or`, so each half keeps its index.
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select('assetId as id')
      .where(({ eb, refTuple, tuple, lit }) =>
        remote.length === 0
          ? lit(false)
          : eb(
              refTuple('instance', 'remoteId'),
              'in',
              remote.map(({ instance, remoteId }) => tuple(instance, remoteId)),
            ),
      )
      .unionAll((eb) =>
        eb
          .selectFrom('asset')
          .select('asset.id')
          .where((eb) => (own.length === 0 ? eb.lit(false) : eb('asset.id', 'in', own)))
          .where(notRemote('asset.originalPath')),
      )
      .execute();
    return rows.map(({ id }) => id);
  }

  /**
  The instance holding each asset's original, and the asset's ID there. The result has one origin per ID,
  in the order of `assetIds`. An asset with no remote row is taken to be this instance's own.
  */
  async originsOf(db: Kysely<DB>, assetIds: string[]): Promise<AssetOrigin[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(['assetId', 'instance', 'remoteId'])
      .where('assetId', 'in', assetIds)
      .execute();
    const remote = new Map(
      rows.map(({ assetId, instance, remoteId }) => [assetId, { assetId: remoteId, assetInstance: instance }]),
    );
    return assetIds.map((assetId) => remote.get(assetId) ?? { assetId, assetInstance: thisInstanceName() });
  }

  /** True when `localId` is an asset whose original is on this instance. */
  async isLocal(trx: Kysely<DB>, localId: string): Promise<boolean> {
    const row = await trx
      .selectFrom('asset')
      .select('id')
      .where('id', '=', localId)
      .where(notRemote('asset.originalPath'))
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The home of each album that contains the asset, or the still it is the video half of; null for a local album. */
  async getAlbumHomes(trx: Kysely<DB>, localId: string): Promise<(string | null)[]> {
    const rows = await trx
      .withTables<Tables>()
      .selectFrom('album_asset')
      .leftJoin(REMOTE_ALBUM, `${REMOTE_ALBUM}.albumId`, 'album_asset.albumId')
      .select(`${REMOTE_ALBUM}.home`)
      .distinct()
      .where((eb) => holdsAsset(eb, localId))
      .execute();
    return rows.map(({ home }) => home);
  }

  /** The asset's original and checksum, by its ID on `instance`. */
  async findForFetch(
    db: Kysely<DB>,
    instance: string,
    remoteId: string,
  ): Promise<
    { localId: string; originalPath: string; checksum: Buffer; checksumAlgorithm: ChecksumAlgorithm } | undefined
  > {
    return db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .innerJoin('asset', 'asset.id', `${TABLE}.assetId`)
      .select(['asset.id as localId', 'asset.originalPath', 'asset.checksum', 'asset.checksumAlgorithm'])
      .where(`${TABLE}.instance`, '=', instance)
      .where(`${TABLE}.remoteId`, '=', remoteId)
      .executeTakeFirst();
  }

  /** Each remote album that contains the asset, or the still it is the video half of, by album ID. */
  async getRemoteAlbums(db: Kysely<DB>, localId: string): Promise<{ home: string; remoteId: string }[]> {
    const rows = await db
      .withTables<Tables>()
      .selectFrom('album_asset')
      .innerJoin(REMOTE_ALBUM, `${REMOTE_ALBUM}.albumId`, 'album_asset.albumId')
      .select([`${REMOTE_ALBUM}.home`, `${REMOTE_ALBUM}.remoteId`, `${REMOTE_ALBUM}.albumId`])
      .distinct()
      .where((eb) => holdsAsset(eb, localId))
      .orderBy(`${REMOTE_ALBUM}.albumId`)
      .execute();
    return rows.map(({ home, remoteId }) => ({ home, remoteId }));
  }

  /** True when another asset of the owner, outside any library, has this checksum. */
  async hasChecksum(trx: Kysely<DB>, ownerId: string, checksum: Buffer, exceptLocalId?: string): Promise<boolean> {
    const row = await trx
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('checksum', '=', checksum)
      .where('libraryId', 'is', null)
      .$if(exceptLocalId !== undefined, (qb) => qb.where('id', '!=', exceptLocalId!))
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Creates or rewrites the asset with its EXIF, files and edits. Returns its local ID, and the old file paths the input no longer has. An input matching the last one applied writes nothing. */
  async upsert(trx: Kysely<DB>, input: RemoteAssetInput): Promise<{ localId: string; stalePaths: string[] }> {
    const db = inTransaction<Tables>(trx, 'A remote asset');
    const assets = new AssetRepository(trx);
    const { instance, remoteId, row, exif, files, edits } = input;
    const lineHash = hashOf(input);

    const current = await db
      .selectFrom(TABLE)
      .select(['assetId', 'lineHash'])
      .where('instance', '=', instance)
      .where('remoteId', '=', remoteId)
      .executeTakeFirst();
    if (current?.lineHash === lineHash) {
      return { localId: current.assetId, stalePaths: [] };
    }

    let localId: string;
    if (current) {
      localId = current.assetId;
      await assets.updateAll([localId], row);
      await db.updateTable(TABLE).set({ lineHash }).where('assetId', '=', localId).execute();
    } else {
      ({ id: localId } = await assets.create(row));
      await db.insertInto(TABLE).values({ assetId: localId, instance, remoteId, lineHash }).execute();
    }

    if (exif) {
      await assets.upsertExif({ exif: { assetId: localId, ...exif }, lockedPropertiesBehavior: 'override' });
    } else {
      await db.deleteFrom('asset_exif').where('assetId', '=', localId).execute();
    }

    const oldFiles = await db.deleteFrom('asset_file').where('assetId', '=', localId).returning('path').execute();
    await assets.upsertFiles(files.map((file) => ({ assetId: localId, ...file })));
    const newPaths = new Set(files.map(({ path }) => path));
    const stalePaths = oldFiles.map(({ path }) => path).filter((path) => !newPaths.has(path));

    // Immich's own replaceAll opens a transaction, which cannot nest in this one. Its triggers keep `isEdited`.
    await db.deleteFrom('asset_edit').where('assetId', '=', localId).execute();
    if (edits.length > 0) {
      await db
        .insertInto('asset_edit')
        .values(edits.map((edit) => ({ assetId: localId, ...edit })))
        .execute();
    }

    return { localId, stalePaths };
  }

  /** Up to `limit` assets of instances not in `trusted` that no album holds, directly or as the video half of a still. */
  async getUnlinkedOfUnlisted(db: Kysely<DB>, trusted: string[], limit: number): Promise<string[]> {
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(`${TABLE}.assetId`)
      .where(`${TABLE}.instance`, '<>', sql<string>`all(${trusted})`)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('album_asset')
              .select('album_asset.assetId')
              .whereRef('album_asset.assetId', '=', `${TABLE}.assetId`),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset as still')
              .innerJoin('album_asset as inAlbum', 'inAlbum.assetId', 'still.id')
              .select('still.id')
              .whereRef('still.livePhotoVideoId', '=', `${TABLE}.assetId`),
          ),
        ),
      )
      .limit(limit)
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  /** Deletes the assets, and returns the paths of their originals and files. */
  async deleteAll(db: Kysely<DB>, ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const originals = await db.selectFrom('asset').select('originalPath').where('id', 'in', ids).execute();
    const files = await db.selectFrom('asset_file').select('path').where('assetId', 'in', ids).execute();
    await db.deleteFrom('asset').where('id', 'in', ids).execute();
    return [...originals.map(({ originalPath }) => originalPath), ...files.map(({ path }) => path)];
  }

  /** True when the asset was not yet in the album. */
  async link(trx: Kysely<DB>, albumId: string, localId: string): Promise<boolean> {
    const db = inTransaction(trx, 'A remote link');
    const existing = await db
      .selectFrom('album_asset')
      .select('assetId')
      .where('albumId', '=', albumId)
      .where('assetId', '=', localId)
      .executeTakeFirst();
    await new AlbumRepository(db).addAssetIds(albumId, [localId]);
    return existing === undefined;
  }

  async unlink(trx: Kysely<DB>, albumId: string, localId: string): Promise<void> {
    await new AlbumRepository(inTransaction(trx, 'A remote link')).removeAssetIds(albumId, [localId]);
  }
}
