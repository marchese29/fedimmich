import { ExpressionBuilder, SelectQueryBuilder, expressionBuilder, sql } from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { columns } from 'src/database.js';
import { AssetVisibility } from 'src/enum.js';
import { notRemote } from 'src/fedimmich/not-remote.js';
import { FedimmichDB, PeerSyncBackfill, PeerSyncBase, PeerSyncRange } from 'src/fedimmich/peer-sync-base.js';

type AssetBuilder = ExpressionBuilder<FedimmichDB, 'asset'>;

type AssetPart = 'asset_exif' | 'asset_file' | 'asset_edit' | 'asset_edit_audit';

const EXIF_COLUMNS = columns.syncAssetExif.filter(
  (column): column is Exclude<typeof column, 'asset_exif.assetId'> => column !== 'asset_exif.assetId',
);

// Postgres wraps base64 output every 76 characters.
const base64 = (column: string) => sql<string>`translate(encode(${sql.ref(column)}, 'base64'), chr(10), '')`;

/** The newest `column` among the rows of `table` that belong to the asset. */
const latest = (eb: AssetBuilder, table: AssetPart, column: 'id' | 'updateId') =>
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
          'asset_file.updatedAt',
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
    eb
      .selectFrom('fedimmich_shadow_user')
      .select('fedimmich_shadow_user.remoteId')
      .whereRef('fedimmich_shadow_user.userId', '=', 'asset.ownerId')
      .as('ownerRemoteId'),
    eb.selectFrom('user').select('user.name').whereRef('user.id', '=', 'asset.ownerId').as('ownerName'),
    eb
      .selectFrom('fedimmich_remote_asset')
      .select('fedimmich_remote_asset.remoteId')
      .whereRef('fedimmich_remote_asset.assetId', '=', 'asset.id')
      .as('remoteId'),
    eb
      .selectFrom('fedimmich_remote_asset')
      .select('fedimmich_remote_asset.remoteId')
      .whereRef('fedimmich_remote_asset.assetId', '=', 'asset.livePhotoVideoId')
      .as('livePhotoVideoRemoteId'),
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

const remoteAssetOf = (eb: AssetBuilder) =>
  eb.selectFrom('fedimmich_remote_asset').whereRef('fedimmich_remote_asset.assetId', '=', 'asset.id');

export class PeerAssetSync extends PeerSyncBase {
  getBackfill(backfill: PeerSyncBackfill) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select('album_asset.updateId')
      .where('album_asset.albumId', '=', backfill.albumId);
    return this.inBackfill(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), backfill).stream();
  }

  /**
  The assets among `ids`, each with its video half. A remote one carries the instance it came from;
  one whose original is a remote path but that came from no instance is absent.
  */
  async getByIds(ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const query = this.db
      .selectFrom('asset')
      .select(assetFields)
      .select((eb) => remoteAssetOf(eb).select('fedimmich_remote_asset.instance').as('remoteInstance'))
      .where('asset.id', 'in', ids)
      .where((eb) =>
        eb.or([eb.exists(remoteAssetOf(eb).select('fedimmich_remote_asset.assetId')), notRemote('asset.originalPath')]),
      );
    return withLivePhotoVideo(query).execute();
  }

  /** Assets whose `changeId` is in range and their video halves, by a link `sentTo` the peer no newer than `linkUpTo`. */
  getUpdates(peer: string, range: PeerSyncRange, linkUpTo: string) {
    const query = this.db
      .selectFrom('asset')
      .select(assetFields)
      .select(changeId.as('changeId'))
      .where('asset.id', 'in', this.linked(peer, range.nowId, linkUpTo))
      .$if(!!range.after, (qb) => qb.where('asset.id', 'in', this.touched(range)));
    return this.inRange(query, changeId, range).stream();
  }

  /** Links removed from an album the peer is home to, for a local user's asset that was then deleted or is now locked. */
  getDeletes(peer: string, range: PeerSyncRange) {
    const localUsers = this.db.selectFrom('fedimmich_shadow_user').select('userId');
    return this.inRange(this.db.selectFrom('album_asset_audit'), sql.ref('album_asset_audit.id'), range)
      .select(['album_asset_audit.id', 'album_asset_audit.assetId'])
      .where('album_asset_audit.albumId', 'in', this.homedAt(peer))
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('asset_audit')
              .select('asset_audit.id')
              .whereRef('asset_audit.assetId', '=', 'album_asset_audit.assetId')
              .where('asset_audit.ownerId', 'not in', localUsers),
          ),
          eb.exists(
            eb
              .selectFrom('asset')
              .select('asset.id')
              .whereRef('asset.id', '=', 'album_asset_audit.assetId')
              .where('asset.visibility', '=', AssetVisibility.Locked)
              .where('asset.ownerId', 'not in', localUsers),
          ),
        ]),
      )
      .stream();
  }

  getCreates(peer: string, range: PeerSyncRange) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select(['album_asset.albumId', 'album_asset.updateId'])
      .where((eb) => this.sentTo(eb, peer, range.nowId));
    return this.inRange(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), range).stream();
  }

  /** A link in a scope album, or one of this instance's own users' assets in an album the peer is home to. */
  private sentTo(eb: ExpressionBuilder<FedimmichDB, 'album_asset' | 'asset'>, peer: string, nowId: string) {
    return eb.or([
      eb('album_asset.albumId', 'in', this.scope(peer, nowId)),
      eb.and([
        eb('album_asset.albumId', 'in', this.homedAt(peer)),
        eb('asset.ownerId', 'not in', eb.selectFrom('fedimmich_shadow_user').select('userId')),
      ]),
    ]);
  }

  /** Assets with a link `sentTo` the peer no later than `linkUpTo`, and their video halves. */
  private linked(peer: string, nowId: string, linkUpTo: string) {
    const links = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .where('album_asset.updateId', '<=', linkUpTo)
      .where((eb) => this.sentTo(eb, peer, nowId));
    return links
      .select('album_asset.assetId as id')
      .union(
        links
          .select((eb) => eb.ref('asset.livePhotoVideoId').$notNull().as('id'))
          .where('asset.livePhotoVideoId', 'is not', null),
      );
  }

  /** Assets with a part written in range, found through each part's indexed id, so `changeId` is only computed for them. */
  private touched(range: PeerSyncRange) {
    const part = (table: AssetPart, column: 'id' | 'updateId') =>
      this.within(
        this.db.selectFrom(table).select(sql.ref<string>(`${table}.assetId`).as('id')),
        sql.ref(`${table}.${column}`),
        range,
      );
    return this.within(this.db.selectFrom('asset').select('asset.id'), sql.ref('asset.updateId'), range)
      .union(part('asset_exif', 'updateId'))
      .union(part('asset_file', 'updateId'))
      .union(part('asset_edit', 'updateId'))
      .union(part('asset_edit_audit', 'id'));
  }
}
