import { Injectable } from '@nestjs/common';
import { Expression, Kysely, SelectQueryBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumUserRole } from 'src/enum.js';
import { assetFields, changeId, withLivePhotoVideo } from 'src/fedimmich/peer-sync-asset.js';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_shadow_user: { userId: string; instance: string; handle: string };
};

export type FedimmichDB = DB & Tables;

export type PeerSyncRange = { nowId: string; after?: string };

export type PeerSyncBackfill = { nowId: string; albumId: string; upTo: string; after?: string };

@Injectable()
export class PeerSyncRepository {
  user: PeerUserSync;
  asset: PeerAssetSync;
  album: PeerAlbumSync;
  member: PeerMemberSync;
  link: PeerLinkSync;

  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
    this.user = new PeerUserSync(this.db);
    this.asset = new PeerAssetSync(this.db);
    this.album = new PeerAlbumSync(this.db);
    this.member = new PeerMemberSync(this.db);
    this.link = new PeerLinkSync(this.db);
  }

  async getNowId(): Promise<string> {
    const { nowId } = await this.db
      .selectNoFrom((eb) => [
        eb.fn<string>('immich_uuid_v7', [sql.raw<Date>("now() - interval '1 millisecond'")]).as('nowId'),
      ])
      .executeTakeFirstOrThrow();
    return nowId;
  }
}

class PeerSyncBase {
  constructor(protected db: Kysely<FedimmichDB>) {}

  protected inRange<QB extends SelectQueryBuilder<any, any, any>>(
    qb: QB,
    column: Expression<string>,
    { nowId, after }: PeerSyncRange,
  ): QB {
    return qb
      .where(column, '<', nowId)
      .$if(!!after, (qb) => qb.where(column, '>', after!))
      .orderBy(column, 'asc') as QB;
  }

  protected inBackfill<QB extends SelectQueryBuilder<any, any, any>>(
    qb: QB,
    column: Expression<string>,
    { upTo, ...range }: PeerSyncBackfill,
  ): QB {
    return this.inRange(qb.where(column, '<=', upTo) as QB, column, range);
  }

  protected peerUsers(peer: string) {
    return this.db
      .selectFrom('fedimmich_shadow_user')
      .select('fedimmich_shadow_user.userId')
      .where('fedimmich_shadow_user.instance', '=', peer);
  }

  /** Memberships of the peer's users, before `nowId`, in albums whose owner is local. */
  protected peerMembers(peer: string, nowId: string) {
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

  protected scope(peer: string, nowId: string) {
    return this.peerMembers(peer, nowId).select('member.albumId');
  }
}

class PeerUserSync extends PeerSyncBase {
  getDeletes(range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('user_audit'), sql.ref('user_audit.id'), range)
      .select(['user_audit.id', 'user_audit.userId'])
      .stream();
  }

  /** Local users, and shadow users of other instances who appear in a scope album. */
  getUpserts(peer: string, range: PeerSyncRange) {
    const scope = this.scope(peer, range.nowId);
    return this.inRange(this.db.selectFrom('user'), sql.ref('user.updateId'), range)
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
}

class PeerAssetSync extends PeerSyncBase {
  getBackfill(backfill: PeerSyncBackfill) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select('album_asset.updateId')
      .where('album_asset.albumId', '=', backfill.albumId);
    return this.inBackfill(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), backfill).stream();
  }

  /** Assets whose `changeId` is in range and their video halves, by a scope album link no newer than `linkUpTo`. */
  getUpdates(peer: string, range: PeerSyncRange, linkUpTo: string) {
    const scope = this.scope(peer, range.nowId);
    return this.inRange(this.db.selectFrom('asset'), changeId, range)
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

  getCreates(peer: string, range: PeerSyncRange) {
    const query = this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select(assetFields)
      .select(['album_asset.albumId', 'album_asset.updateId'])
      .where('album_asset.albumId', 'in', this.scope(peer, range.nowId));
    return this.inRange(withLivePhotoVideo(query), sql.ref('album_asset.updateId'), range).stream();
  }
}

class PeerAlbumSync extends PeerSyncBase {
  /** Scope albums with the first time one of the peer's users joined each. */
  getJoined(peer: string, nowId: string, fromJoinId?: string) {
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

  /** Albums one of the peer's users left, or that were deleted, and that are not in scope now. */
  getDeletes(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album_audit'), sql.ref('album_audit.id'), range)
      .select(['album_audit.id', 'album_audit.albumId'])
      .where('album_audit.userId', 'in', this.peerUsers(peer))
      .where('album_audit.albumId', 'not in', this.scope(peer, range.nowId))
      .stream();
  }

  getUpserts(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album'), sql.ref('album.updateId'), range)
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
}

class PeerMemberSync extends PeerSyncBase {
  getDeletes(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album_user_audit'), sql.ref('album_user_audit.id'), range)
      .select(['album_user_audit.id', 'album_user_audit.albumId', 'album_user_audit.userId'])
      .where('album_user_audit.albumId', 'in', this.scope(peer, range.nowId))
      .stream();
  }

  getBackfill(backfill: PeerSyncBackfill) {
    const query = this.members().where('album_user.albumId', '=', backfill.albumId);
    return this.inBackfill(query, sql.ref('album_user.updateId'), backfill).stream();
  }

  getUpserts(peer: string, range: PeerSyncRange) {
    const query = this.members().where('album_user.albumId', 'in', this.scope(peer, range.nowId));
    return this.inRange(query, sql.ref('album_user.updateId'), range).stream();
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
}

class PeerLinkSync extends PeerSyncBase {
  getDeletes(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album_asset_audit'), sql.ref('album_asset_audit.id'), range)
      .select(['album_asset_audit.id', 'album_asset_audit.albumId', 'album_asset_audit.assetId'])
      .where('album_asset_audit.albumId', 'in', this.scope(peer, range.nowId))
      .stream();
  }

  getBackfill(backfill: PeerSyncBackfill) {
    const query = this.links().where('album_asset.albumId', '=', backfill.albumId);
    return this.inBackfill(query, sql.ref('album_asset.updateId'), backfill).stream();
  }

  getUpserts(peer: string, range: PeerSyncRange) {
    const query = this.links().where('album_asset.albumId', 'in', this.scope(peer, range.nowId));
    return this.inRange(query, sql.ref('album_asset.updateId'), range).stream();
  }

  private links() {
    return this.db
      .selectFrom('album_asset')
      .select(['album_asset.albumId', 'album_asset.assetId', 'album_asset.updateId']);
  }
}
