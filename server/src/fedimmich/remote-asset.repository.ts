import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import { columns } from 'src/database.js';
import { AssetEditAction, AssetEditParameters } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { isChanged } from 'src/fedimmich/compare.js';
import { notRemote } from 'src/fedimmich/not-remote.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_asset';
const REMOTE_ALBUM = 'fedimmich_remote_album';

type Tables = {
  [TABLE]: { assetId: string; instance: string; remoteId: string };
  [REMOTE_ALBUM]: { albumId: string; home: string; remoteId: string };
};

type RemoteDB = Kysely<DB & Tables>;

const EXIF_COLUMNS = columns.syncAssetExif.filter(
  (column): column is Exclude<typeof column, 'asset_exif.assetId'> => column !== 'asset_exif.assetId',
);

const ASSET_COLUMNS = [
  'ownerId',
  'type',
  'originalPath',
  'originalFileName',
  'checksum',
  'checksumAlgorithm',
  'thumbhash',
  'fileCreatedAt',
  'fileModifiedAt',
  'localDateTime',
  'createdAt',
  'duration',
  'width',
  'height',
  'visibility',
  'deletedAt',
  'status',
  'livePhotoVideoId',
] as const;

/** The asset row; IDs are local. */
export type RemoteAssetFields = {
  ownerId: string;
  type: AssetType;
  originalPath: string;
  originalFileName: string;
  checksum: Buffer;
  checksumAlgorithm: ChecksumAlgorithm;
  thumbhash: Buffer | null;
  fileCreatedAt: Date;
  fileModifiedAt: Date;
  localDateTime: Date;
  createdAt: Date;
  duration: number | null;
  width: number | null;
  height: number | null;
  visibility: AssetVisibility;
  deletedAt: Date | null;
  status: AssetStatus;
  livePhotoVideoId: string | null;
};

export type RemoteExif = {
  description: string;
  exifImageWidth: number | null;
  exifImageHeight: number | null;
  fileSizeInByte: number | null;
  orientation: string | null;
  dateTimeOriginal: Date | null;
  modifyDate: Date | null;
  timeZone: string | null;
  latitude: number | null;
  longitude: number | null;
  projectionType: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  make: string | null;
  model: string | null;
  lensModel: string | null;
  fNumber: number | null;
  focalLength: number | null;
  iso: number | null;
  exposureTime: string | null;
  profileDescription: string | null;
  rating: number | null;
  fps: number | null;
};

export type RemoteAssetFile = {
  type: AssetFileType;
  isEdited: boolean;
  isProgressive: boolean;
  isTransparent: boolean;
  path: string;
};

export type RemoteAssetEdit = { sequence: number; action: AssetEditAction; parameters: AssetEditParameters };

/** An asset as its owner's instance sends it; `remoteId` is the asset's ID on `instance`. */
export type RemoteAssetInput = {
  instance: string;
  remoteId: string;
  asset: RemoteAssetFields;
  exif: RemoteExif | null;
  /** At most one per type and `isEdited`. */
  files: RemoteAssetFile[];
  edits: RemoteAssetEdit[];
};

const inTransaction = (trx: Kysely<DB>) => {
  if (!trx.isTransaction) {
    throw new Error('A remote asset is written inside a transaction');
  }
  return trx.withTables<Tables>();
};

const findAsset = (db: RemoteDB, instance: string, remoteId: string) =>
  db
    .selectFrom(TABLE)
    .innerJoin('asset', 'asset.id', `${TABLE}.assetId`)
    .select('asset.id')
    .select(ASSET_COLUMNS.map((column) => `asset.${column}` as const))
    .where(`${TABLE}.instance`, '=', instance)
    .where(`${TABLE}.remoteId`, '=', remoteId)
    .executeTakeFirst();

const insertAsset = async (db: RemoteDB, asset: RemoteAssetFields): Promise<string> => {
  const { id } = await db.insertInto('asset').values(asset).returning('id').executeTakeFirstOrThrow();
  return id;
};

const writeExif = async (db: RemoteDB, assetId: string, exif: RemoteExif | null) => {
  const current = await db
    .selectFrom('asset_exif')
    .select(EXIF_COLUMNS)
    .where('assetId', '=', assetId)
    .executeTakeFirst();
  if (!exif) {
    if (current) {
      await db.deleteFrom('asset_exif').where('assetId', '=', assetId).execute();
    }
    return;
  }
  if (!current) {
    await db
      .insertInto('asset_exif')
      .values({ assetId, ...exif })
      .execute();
  } else if (isChanged(current, exif)) {
    await db.updateTable('asset_exif').set(exif).where('assetId', '=', assetId).execute();
  }
};

const fileKey = ({ type, isEdited }: RemoteAssetFile) => `${type} ${isEdited}`;

const writeFiles = async (db: RemoteDB, assetId: string, files: RemoteAssetFile[]) => {
  const current = await db
    .selectFrom('asset_file')
    .select(['id', 'type', 'isEdited', 'isProgressive', 'isTransparent', 'path'])
    .where('assetId', '=', assetId)
    .execute();
  const byKey = new Map(current.map((file) => [fileKey(file), file]));
  const kept = new Set(files.map((file) => fileKey(file)));

  const stale = current.filter((file) => !kept.has(fileKey(file))).map(({ id }) => id);
  if (stale.length > 0) {
    await db.deleteFrom('asset_file').where('id', 'in', stale).execute();
  }

  for (const file of files) {
    const row = byKey.get(fileKey(file));
    if (!row) {
      await db
        .insertInto('asset_file')
        .values({ assetId, ...file })
        .execute();
    } else if (isChanged(row, file)) {
      await db.updateTable('asset_file').set(file).where('id', '=', row.id).execute();
    }
  }
};

/** Edits are replaced as a whole, under local IDs. Immich's triggers keep `asset.isEdited` in step. */
const writeEdits = async (db: RemoteDB, assetId: string, edits: RemoteAssetEdit[]) => {
  const current = await db
    .selectFrom('asset_edit')
    .select(['sequence', 'action', 'parameters'])
    .where('assetId', '=', assetId)
    .orderBy('sequence')
    .execute();
  const next = edits.toSorted((a, b) => a.sequence - b.sequence);
  if (isDeepStrictEqual(current, next)) {
    return;
  }
  if (current.length > 0) {
    await db.deleteFrom('asset_edit').where('assetId', '=', assetId).execute();
  }
  if (next.length > 0) {
    await db
      .insertInto('asset_edit')
      .values(next.map((edit) => ({ assetId, ...edit })))
      .execute();
  }
};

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

  /** True when `assetId` is an asset whose original is on this instance. */
  async isLocal(trx: Kysely<DB>, assetId: string): Promise<boolean> {
    const row = await trx
      .selectFrom('asset')
      .select('id')
      .where('id', '=', assetId)
      .where(notRemote('asset.originalPath'))
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The home of each album holding the asset, or the still it is the video half of; null for a local album. */
  async getHolders(trx: Kysely<DB>, assetId: string): Promise<(string | null)[]> {
    const rows = await trx
      .withTables<Tables>()
      .selectFrom('album_asset')
      .leftJoin(REMOTE_ALBUM, `${REMOTE_ALBUM}.albumId`, 'album_asset.albumId')
      .select(`${REMOTE_ALBUM}.home`)
      .distinct()
      .where((eb) =>
        eb.or([
          eb('album_asset.assetId', '=', assetId),
          eb(
            'album_asset.assetId',
            'in',
            eb.selectFrom('asset').select('asset.id').where('asset.livePhotoVideoId', '=', assetId),
          ),
        ]),
      )
      .execute();
    return rows.map(({ home }) => home);
  }

  /** True when another asset of the owner, outside any library, has this checksum. */
  async hasChecksum(trx: Kysely<DB>, ownerId: string, checksum: Buffer, exceptAssetId?: string): Promise<boolean> {
    const row = await trx
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('checksum', '=', checksum)
      .where('libraryId', 'is', null)
      .$if(exceptAssetId !== undefined, (qb) => qb.where('id', '!=', exceptAssetId!))
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Creates or updates the asset with its EXIF, files and edits, and returns its local ID. Unchanged rows are not written. */
  async upsert(trx: Kysely<DB>, input: RemoteAssetInput): Promise<string> {
    const db = inTransaction(trx);
    const { instance, remoteId, asset, exif, files, edits } = input;

    let id: string;
    const current = await findAsset(db, instance, remoteId);
    if (current) {
      id = current.id;
      if (isChanged(current, asset)) {
        await db.updateTable('asset').set(asset).where('id', '=', id).execute();
      }
    } else {
      id = await insertAsset(db, asset);
      await db.insertInto(TABLE).values({ assetId: id, instance, remoteId }).execute();
    }

    await writeExif(db, id, exif);
    await writeFiles(db, id, files);
    await writeEdits(db, id, edits);
    return id;
  }

  async link(trx: Kysely<DB>, albumId: string, assetId: string): Promise<void> {
    await inTransaction(trx)
      .insertInto('album_asset')
      .values({ albumId, assetId })
      .onConflict((oc) => oc.columns(['albumId', 'assetId']).doNothing())
      .execute();
  }
}
