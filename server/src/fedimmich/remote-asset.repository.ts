import { Injectable } from '@nestjs/common';
import { ExpressionBuilder, Insertable, Kysely, sql } from 'kysely';
import { createHash } from 'node:crypto';
import { ChecksumAlgorithm } from 'src/enum.js';
import { isThisInstance, thisInstanceName } from 'src/fedimmich/config.js';
import { notRemote } from 'src/fedimmich/not-remote.js';
import { inTransaction } from 'src/fedimmich/transaction.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_asset';
const REMOTE_ALBUM = 'fedimmich_remote_album';

type Tables = {
  [TABLE]: { assetId: string; instance: string; remoteId: string; lineHash: string; deletedAt: Date | null };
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

/**
The row that ties an asset to its ID at its owner's instance, with a hash of the last input applied.
Deleting the asset marks the row deleted and keeps it, so its origin can still be named.
*/
export type RemoteAsset = { assetId: string; lineHash: string };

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

const keyOf = (instance: string, remoteId: string) => JSON.stringify([instance, remoteId]);

/** The local IDs a lookup found, read by each asset's origin. */
export class LocalAssetIds {
  constructor(private readonly found: Map<string, string>) {}

  get({ assetInstance, assetId }: AssetOrigin): string | undefined {
    return this.found.get(keyOf(isThisInstance(assetInstance) ? thisInstanceName() : assetInstance, assetId));
  }

  ids(): string[] {
    return [...new Set(this.found.values())];
  }
}

/** Assets whose owner is a user of another instance, keyed by that instance and the asset's ID there. */
@Injectable()
export class RemoteAssetRepository {
  async find(trx: Kysely<DB>, instance: string, remoteId: string): Promise<RemoteAsset | undefined> {
    return trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(['assetId', 'lineHash'])
      .where('instance', '=', instance)
      .where('remoteId', '=', remoteId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  /** The local IDs of those of `origins` this instance has: its own assets, and remote assets. */
  async localIdsOf(db: Kysely<DB>, origins: AssetOrigin[]): Promise<LocalAssetIds> {
    if (origins.length === 0) {
      return new LocalAssetIds(new Map());
    }
    const own = origins.filter(({ assetInstance }) => isThisInstance(assetInstance)).map(({ assetId }) => assetId);
    const remote = origins
      .filter(({ assetInstance }) => !isThisInstance(assetInstance))
      .map(({ assetInstance, assetId }) => ({ instance: assetInstance, remoteId: assetId }));

    // A union rather than a join with `or`, so each half keeps its index.
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(['instance', 'remoteId', 'assetId as localId'])
      .where('deletedAt', 'is', null)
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
          .select([
            sql<string>`cast(${thisInstanceName()} as text)`.as('instance'),
            'asset.id as remoteId',
            'asset.id as localId',
          ])
          .where((eb) => (own.length === 0 ? eb.lit(false) : eb('asset.id', 'in', own)))
          .where(notRemote('asset.originalPath')),
      )
      .execute();

    return new LocalAssetIds(
      new Map(rows.map(({ instance, remoteId, localId }) => [keyOf(instance, remoteId), localId])),
    );
  }

  /** The IDs among `assetIds` of assets that are not in the trash. */
  async untrashedAmong(db: Kysely<DB>, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', 'in', assetIds)
      .where('asset.deletedAt', 'is', null)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  /**
  The instance holding each asset's original, and the asset's ID there, by local ID. An asset with a remote
  row is that instance's; one without, whose original is not a remote path, is this instance's own.
  An ID that names no asset is absent.
  */
  async originsOf(db: Kysely<DB>, assetIds: string[]): Promise<Map<string, AssetOrigin>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await db
      .withTables<Tables>()
      .selectFrom('asset')
      .leftJoin(TABLE, `${TABLE}.assetId`, 'asset.id')
      .select(['asset.id', `${TABLE}.instance`, `${TABLE}.remoteId`])
      .where('asset.id', 'in', assetIds)
      .where((eb) => eb.or([eb(`${TABLE}.assetId`, 'is not', null), notRemote('asset.originalPath')]))
      .execute();
    return new Map(
      rows.map(({ id, instance, remoteId }) => [
        id,
        instance === null || remoteId === null
          ? { assetId: id, assetInstance: thisInstanceName() }
          : { assetId: remoteId, assetInstance: instance },
      ]),
    );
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

  /**
  Each album that contains the asset, or the still it is the video half of: local albums first, then by home and album ID.
  `home` is null for a local album. `idAtHome` is the album's ID on its home instance.
  */
  async getAlbumsForFetch(db: Kysely<DB>, localId: string): Promise<{ home: string | null; idAtHome: string }[]> {
    const rows = await db
      .withTables<Tables>()
      .selectFrom('album_asset')
      .leftJoin(REMOTE_ALBUM, `${REMOTE_ALBUM}.albumId`, 'album_asset.albumId')
      .select([
        `${REMOTE_ALBUM}.home`,
        (eb) => eb.fn.coalesce(`${REMOTE_ALBUM}.remoteId`, 'album_asset.albumId').as('idAtHome'),
        'album_asset.albumId',
      ])
      .distinct()
      .where((eb) => holdsAsset(eb, localId))
      .orderBy(`${REMOTE_ALBUM}.home`, (ob) => ob.asc().nullsFirst())
      .orderBy('album_asset.albumId')
      .execute();
    return rows.map(({ home, idAtHome }) => ({ home, idAtHome }));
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

  /** Creates the asset with its EXIF, files and edits, and returns its local ID. */
  async create(trx: Kysely<DB>, input: RemoteAssetInput): Promise<string> {
    const db = inTransaction<Tables>(trx, 'A remote asset');
    const { instance, remoteId, row } = input;
    const { id: localId } = await new AssetRepository(trx).create(row);
    await db
      .insertInto(TABLE)
      .values({ assetId: localId, instance, remoteId, lineHash: hashOf(input) })
      .execute();
    await this.writeParts(db, trx, localId, input);
    return localId;
  }

  /** Rewrites the asset, and returns the old file paths the input no longer has. An input matching the last one applied writes nothing. */
  async update(trx: Kysely<DB>, asset: RemoteAsset, input: RemoteAssetInput): Promise<{ stalePaths: string[] }> {
    const db = inTransaction<Tables>(trx, 'A remote asset');
    const lineHash = hashOf(input);
    if (asset.lineHash === lineHash) {
      return { stalePaths: [] };
    }

    await new AssetRepository(trx).updateAll([asset.assetId], input.row);
    await db.updateTable(TABLE).set({ lineHash }).where('assetId', '=', asset.assetId).execute();
    return { stalePaths: await this.writeParts(db, trx, asset.assetId, input) };
  }

  private async writeParts(
    db: Kysely<DB & Tables>,
    trx: Kysely<DB>,
    localId: string,
    { exif, files, edits }: RemoteAssetInput,
  ): Promise<string[]> {
    const assets = new AssetRepository(trx);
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

    return stalePaths;
  }

  /** Up to `limit` assets of instances not in `trusted` that no album holds, directly or as the video half of a still. */
  async getUnlinkedOfUnlisted(db: Kysely<DB>, trusted: string[], limit: number): Promise<string[]> {
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select(`${TABLE}.assetId`)
      .where(`${TABLE}.instance`, '<>', sql<string>`all(${trusted})`)
      .where(`${TABLE}.deletedAt`, 'is', null)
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

  /**
  The local IDs, by remote ID, of those assets the `instance` holds, and the IDs of the video halves of
  those that no asset outside them uses.
  */
  async getAssetsToDelete(
    db: Kysely<DB>,
    instance: string,
    remoteIds: string[],
  ): Promise<{ localIds: Map<string, string>; freeVideoIds: string[] }> {
    if (remoteIds.length === 0) {
      return { localIds: new Map(), freeVideoIds: [] };
    }
    const rows = await db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .innerJoin('asset', 'asset.id', `${TABLE}.assetId`)
      .select([`${TABLE}.remoteId`, `${TABLE}.assetId`, 'asset.livePhotoVideoId'])
      .where(`${TABLE}.instance`, '=', instance)
      .where(`${TABLE}.remoteId`, 'in', remoteIds)
      .execute();
    const localIds = new Map(rows.map(({ remoteId, assetId }) => [remoteId, assetId]));
    const videoIds = [...new Set(rows.map(({ livePhotoVideoId }) => livePhotoVideoId))].filter((id) => id !== null);
    if (videoIds.length === 0) {
      return { localIds, freeVideoIds: [] };
    }

    const free = await db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', 'in', videoIds)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset as still')
              .select('still.id')
              .whereRef('still.livePhotoVideoId', '=', 'asset.id')
              .where('still.id', 'not in', localIds.values().toArray()),
          ),
        ),
      )
      .execute();
    return { localIds, freeVideoIds: free.map(({ id }) => id) };
  }

  /** Marks the origin rows of the assets deleted, deletes the assets, and returns the paths of their originals and files. */
  async deleteAll(db: Kysely<DB>, ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const originals = await db.selectFrom('asset').select('originalPath').where('id', 'in', ids).execute();
    const files = await db.selectFrom('asset_file').select('path').where('assetId', 'in', ids).execute();
    // One statement, so the mark and the delete stand or fall together outside a transaction.
    await db
      .withTables<Tables>()
      .with('marked', (qb) =>
        qb
          .updateTable(TABLE)
          .set({ deletedAt: sql<Date>`now()` })
          .where('assetId', 'in', ids)
          .where('deletedAt', 'is', null)
          .returning('assetId'),
      )
      .deleteFrom('asset')
      .where('id', 'in', ids)
      .execute();
    return [...originals.map(({ originalPath }) => originalPath), ...files.map(({ path }) => path)];
  }

  /** Marks the origin rows of every asset the user owns deleted. */
  async markDeletedOfOwner(trx: Kysely<DB>, ownerId: string): Promise<void> {
    await inTransaction<Tables>(trx, 'A remote asset')
      .updateTable(TABLE)
      .set({ deletedAt: sql<Date>`now()` })
      .where('deletedAt', 'is', null)
      .where('assetId', 'in', (eb) => eb.selectFrom('asset').select('asset.id').where('asset.ownerId', '=', ownerId))
      .execute();
  }

  /** True when any of the assets was not yet in the album. */
  async link(trx: Kysely<DB>, albumId: string, localIds: string[]): Promise<boolean> {
    const albums = new AlbumRepository(inTransaction(trx, 'A remote link'));
    const existing = await albums.getAssetIds(albumId, localIds);
    await albums.addAssetIds(albumId, localIds);
    return localIds.some((id) => !existing.has(id));
  }

  async unlink(trx: Kysely<DB>, albumId: string, localIds: string[]): Promise<void> {
    await new AlbumRepository(inTransaction(trx, 'A remote link')).removeAssetIds(albumId, localIds);
  }
}
