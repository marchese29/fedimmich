import { Injectable } from '@nestjs/common';
import { Expression, ExpressionBuilder, Kysely, SelectQueryBuilder, sql } from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { columns } from 'src/database.js';
import { AlbumUserRole, AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_shadow_user: { userId: string; instance: string; handle: string };
};

type FedimmichDB = DB & Tables;

export type PeerSyncRange = { nowId: string; after?: string };

export type PeerSyncBackfill = { nowId: string; albumId: string; upTo: string; after?: string };

const EXIF_COLUMNS = columns.syncAssetExif.filter(
  (column): column is Exclude<typeof column, 'asset_exif.assetId'> => column !== 'asset_exif.assetId',
);

// Postgres wraps base64 output every 76 characters.
const base64 = (column: string) => sql<string>`translate(encode(${sql.ref(column)}, 'base64'), chr(10), '')`;

const changeId = sql<string>`greatest(
  "asset"."updateId",
  (select "updateId" from "asset_exif" where "assetId" = "asset"."id"),
  (select "updateId" from "asset_file" where "assetId" = "asset"."id" order by "updateId" desc limit 1),
  (select "updateId" from "asset_edit" where "assetId" = "asset"."id" order by "updateId" desc limit 1),
  (select "id" from "asset_edit_audit" where "assetId" = "asset"."id" order by "id" desc limit 1)
)`;

const assetFields = (eb: ExpressionBuilder<FedimmichDB, 'asset'>) =>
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

const withLivePhotoVideo = <O>(qb: SelectQueryBuilder<FedimmichDB, 'asset', O>) =>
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

const inRange = <QB extends SelectQueryBuilder<any, any, any>>(
  qb: QB,
  column: Expression<string>,
  { nowId, after }: PeerSyncRange,
): QB =>
  qb
    .where(column, '<', nowId)
    .$if(!!after, (qb) => qb.where(column, '>', after!))
    .orderBy(column, 'asc') as QB;

const inBackfill = <QB extends SelectQueryBuilder<any, any, any>>(
  qb: QB,
  column: Expression<string>,
  { upTo, ...range }: PeerSyncBackfill,
): QB => inRange(qb.where(column, '<=', upTo) as QB, column, range);

@Injectable()
export class PeerSyncRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  async getNowId(): Promise<string> {
    const { nowId } = await this.db
      .selectNoFrom((eb) => [
        eb.fn<string>('immich_uuid_v7', [sql.raw<Date>("now() - interval '1 millisecond'")]).as('nowId'),
      ])
      .executeTakeFirstOrThrow();
    return nowId;
  }

  /** Scope albums with the first time one of the peer's users joined each. */
  getJoinedAlbums(peer: string, nowId: string, fromJoinId?: string) {
    const joined = this.peerMembers(peer, nowId)
      .select(['member.albumId', 'member.createId as joinId'])
      .distinctOn('member.albumId')
      .orderBy('member.albumId')
      .orderBy('member.createId');

    return this.db
      .selectFrom(joined.as('joined'))
      .select(['joined.albumId', 'joined.joinId'])
      .$if(!!fromJoinId, (qb) => qb.where('joined.joinId', '>=', fromJoinId!))
      .orderBy('joined.joinId')
      .execute();
  }

  getUserDeletes(range: PeerSyncRange) {
    return inRange(this.db.selectFrom('user_audit'), sql.ref('user_audit.id'), range)
      .select(['user_audit.id', 'user_audit.userId'])
      .stream();
  }

  /** Local users, and shadow users of other instances who appear in a scope album. */
  getUsers(peer: string, range: PeerSyncRange) {
    const scope = this.scope(peer, range.nowId);
    return inRange(this.db.selectFrom('user'), sql.ref('user.updateId'), range)
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'user.id')
      .select([
        'user.id',
        'user.name',
        'user.profileImagePath',
        'user.profileChangedAt',
        'user.deletedAt',
        'user.updateId',
        'fedimmich_shadow_user.instance',
      ])
      .where((eb) =>
        eb.or([
          eb('fedimmich_shadow_user.userId', 'is', null),
          eb.and([
            eb('fedimmich_shadow_user.instance', '<>', peer),
            eb.or([
              eb(
                'user.id',
                'in',
                eb.selectFrom('album_user').select('album_user.userId').where('album_user.albumId', 'in', scope),
              ),
              eb(
                'user.id',
                'in',
                eb
                  .selectFrom('album_asset')
                  .innerJoin('asset', 'asset.id', 'album_asset.assetId')
                  .select('asset.ownerId')
                  .where('album_asset.albumId', 'in', scope),
              ),
            ]),
          ]),
        ]),
      )
      .stream();
  }

  getAssetBackfill(backfill: PeerSyncBackfill) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select('album_asset.updateId')
      .where('album_asset.albumId', '=', backfill.albumId);
    return inBackfill(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), backfill).stream();
  }

  /** Assets whose `changeId` is in range and their video halves, by a scope album link no newer than `linkUpTo`. */
  getAssetUpdates(peer: string, range: PeerSyncRange, linkUpTo: string) {
    const scope = this.scope(peer, range.nowId);
    return inRange(this.db.selectFrom('asset'), changeId, range)
      .select(assetFields)
      .select(changeId.as('changeId'))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_asset')
            .where('album_asset.updateId', '<=', linkUpTo)
            .where('album_asset.albumId', 'in', scope)
            .where((eb) =>
              eb.or([
                eb('album_asset.assetId', '=', eb.ref('asset.id')),
                eb.exists(
                  eb
                    .selectFrom('asset as still')
                    .whereRef('still.id', '=', 'album_asset.assetId')
                    .whereRef('still.livePhotoVideoId', '=', 'asset.id'),
                ),
              ]),
            ),
        ),
      )
      .stream();
  }

  getAssetCreates(peer: string, range: PeerSyncRange) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select(['album_asset.albumId', 'album_asset.updateId'])
      .where('album_asset.albumId', 'in', this.scope(peer, range.nowId));
    return inRange(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), range).stream();
  }

  /** Albums one of the peer's users left, or that were deleted, and that are not in scope now. */
  getAlbumDeletes(peer: string, range: PeerSyncRange) {
    return inRange(this.db.selectFrom('album_audit'), sql.ref('album_audit.id'), range)
      .select(['album_audit.id', 'album_audit.albumId'])
      .where('album_audit.userId', 'in', this.peerUsers(peer))
      .where('album_audit.albumId', 'not in', this.scope(peer, range.nowId))
      .stream();
  }

  getAlbums(peer: string, range: PeerSyncRange) {
    return inRange(this.db.selectFrom('album'), sql.ref('album.updateId'), range)
      .select([
        'album.id',
        'album.albumName',
        'album.description',
        'album.createdAt',
        'album.updatedAt',
        'album.albumThumbnailAssetId',
        'album.isActivityEnabled',
        'album.order',
        'album.updateId',
      ])
      .where('album.id', 'in', this.scope(peer, range.nowId))
      .stream();
  }

  getMemberDeletes(peer: string, range: PeerSyncRange) {
    return inRange(this.db.selectFrom('album_user_audit'), sql.ref('album_user_audit.id'), range)
      .select(['album_user_audit.id', 'album_user_audit.albumId', 'album_user_audit.userId'])
      .where('album_user_audit.albumId', 'in', this.scope(peer, range.nowId))
      .stream();
  }

  getMemberBackfill(backfill: PeerSyncBackfill) {
    const query = this.members().where('album_user.albumId', '=', backfill.albumId);
    return inBackfill(query, sql.ref('album_user.updateId'), backfill).stream();
  }

  getMembers(peer: string, range: PeerSyncRange) {
    const query = this.members().where('album_user.albumId', 'in', this.scope(peer, range.nowId));
    return inRange(query, sql.ref('album_user.updateId'), range).stream();
  }

  getLinkDeletes(peer: string, range: PeerSyncRange) {
    return inRange(this.db.selectFrom('album_asset_audit'), sql.ref('album_asset_audit.id'), range)
      .select(['album_asset_audit.id', 'album_asset_audit.albumId', 'album_asset_audit.assetId'])
      .where('album_asset_audit.albumId', 'in', this.scope(peer, range.nowId))
      .stream();
  }

  getLinkBackfill(backfill: PeerSyncBackfill) {
    const query = this.links().where('album_asset.albumId', '=', backfill.albumId);
    return inBackfill(query, sql.ref('album_asset.updateId'), backfill).stream();
  }

  getLinks(peer: string, range: PeerSyncRange) {
    const query = this.links().where('album_asset.albumId', 'in', this.scope(peer, range.nowId));
    return inRange(query, sql.ref('album_asset.updateId'), range).stream();
  }

  private peerUsers(peer: string) {
    return this.db
      .selectFrom('fedimmich_shadow_user')
      .select('fedimmich_shadow_user.userId')
      .where('fedimmich_shadow_user.instance', '=', peer);
  }

  /** Memberships of the peer's users, before `nowId`, in albums whose owner is local. */
  private peerMembers(peer: string, nowId: string) {
    return this.db
      .selectFrom('album_user as member')
      .where('member.userId', 'in', this.peerUsers(peer))
      .where('member.createId', '<', nowId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_user as owner')
            .whereRef('owner.albumId', '=', 'member.albumId')
            .where('owner.role', '=', AlbumUserRole.Owner)
            .where('owner.userId', 'not in', eb.selectFrom('fedimmich_shadow_user').select('userId')),
        ),
      );
  }

  private scope(peer: string, nowId: string) {
    return this.peerMembers(peer, nowId).select('member.albumId');
  }

  private members() {
    return this.db
      .selectFrom('album_user')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'album_user.userId')
      .select([
        'album_user.albumId',
        'album_user.userId',
        'album_user.role',
        'album_user.updateId',
        'fedimmich_shadow_user.instance',
        'user.name',
      ]);
  }

  private links() {
    return this.db
      .selectFrom('album_asset')
      .select(['album_asset.albumId', 'album_asset.assetId', 'album_asset.updateId']);
  }
}
