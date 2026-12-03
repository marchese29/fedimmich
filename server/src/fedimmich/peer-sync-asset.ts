import { ExpressionBuilder, SelectQueryBuilder, expressionBuilder, sql } from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { columns } from 'src/database.js';
import { AssetVisibility } from 'src/enum.js';
import type { FedimmichDB } from 'src/fedimmich/peer-sync.repository.js';

type AssetBuilder = ExpressionBuilder<FedimmichDB, 'asset'>;

const EXIF_COLUMNS = columns.syncAssetExif.filter(
  (column): column is Exclude<typeof column, 'asset_exif.assetId'> => column !== 'asset_exif.assetId',
);

// Postgres wraps base64 output every 76 characters.
const base64 = (column: string) => sql<string>`translate(encode(${sql.ref(column)}, 'base64'), chr(10), '')`;

/** The newest `column` among the rows of `table` that belong to the asset. */
const latest = (
  eb: AssetBuilder,
  table: 'asset_exif' | 'asset_file' | 'asset_edit' | 'asset_edit_audit',
  column: 'id' | 'updateId',
) =>
  eb
    .selectFrom(table)
    .select(sql.ref<string>(`${table}.${column}`).as(column))
    .where(sql.ref(`${table}.assetId`), '=', eb.ref('asset.id'))
    .orderBy(sql.ref(`${table}.${column}`), 'desc')
    .limit(1);

/** An asset line is one unit, so a change to any part of it moves this. */
export const changeId = (() => {
  const eb = expressionBuilder<FedimmichDB, 'asset'>();
  return eb.fn<string>('greatest', [
    eb.ref('asset.updateId'),
    latest(eb, 'asset_exif', 'updateId'),
    latest(eb, 'asset_file', 'updateId'),
    latest(eb, 'asset_edit', 'updateId'),
    latest(eb, 'asset_edit_audit', 'id'),
  ]);
})();

export const assetFields = (eb: AssetBuilder) =>
  [
    'asset.id',
    'asset.ownerId',
    'asset.type',
    'asset.originalPath',
    'asset.originalFileName',
    base64('asset.checksum').as('checksum'),
    'asset.checksumAlgorithm',
    base64('asset.thumbhash').as('thumbhash'),
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.localDateTime',
    'asset.createdAt',
    'asset.duration',
    'asset.width',
    'asset.height',
    'asset.visibility',
    'asset.deletedAt',
    'asset.livePhotoVideoId',
    'asset.isEdited',
    jsonArrayFrom(
      eb
        .selectFrom('asset_file')
        .select([
          'asset_file.type',
          'asset_file.isEdited',
          'asset_file.isProgressive',
          'asset_file.isTransparent',
          'asset_file.path',
        ])
        .whereRef('asset_file.assetId', '=', 'asset.id')
        .orderBy('asset_file.type')
        .orderBy('asset_file.isEdited'),
    ).as('files'),
    jsonObjectFrom(eb.selectFrom('asset_exif').select(EXIF_COLUMNS).whereRef('asset_exif.assetId', '=', 'asset.id')).as(
      'exif',
    ),
    jsonArrayFrom(
      eb
        .selectFrom('asset_edit')
        .select(['asset_edit.id', 'asset_edit.sequence', 'asset_edit.action', 'asset_edit.parameters'])
        .whereRef('asset_edit.assetId', '=', 'asset.id')
        .orderBy('asset_edit.sequence'),
    ).as('edits'),
    eb
      .selectFrom('fedimmich_shadow_user')
      .select('fedimmich_shadow_user.instance')
      .whereRef('fedimmich_shadow_user.userId', '=', 'asset.ownerId')
      .as('ownerInstance'),
    eb.selectFrom('user').select('user.name').whereRef('user.id', '=', 'asset.ownerId').as('ownerName'),
  ] as const;

export const withLivePhotoVideo = <O>(qb: SelectQueryBuilder<FedimmichDB, 'asset', O>) =>
  qb
    .leftJoin('asset as live', (join) =>
      join.onRef('live.id', '=', 'asset.livePhotoVideoId').on('live.visibility', '=', AssetVisibility.Hidden),
    )
    // The inner "asset" shadows the outer one, so the shared fields read the video.
    .select((eb) =>
      jsonObjectFrom(eb.selectFrom('asset').select(assetFields).whereRef('asset.id', '=', 'live.id')).as(
        'livePhotoVideo',
      ),
    );
