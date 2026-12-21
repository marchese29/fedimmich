import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumUserRole } from 'src/enum.js';
import { PeerAssetSync } from 'src/fedimmich/peer-sync-asset.js';
import { FedimmichDB, PeerSyncBackfill, PeerSyncBase, PeerSyncRange, Tables } from 'src/fedimmich/peer-sync-base.js';
import { DB } from 'src/schema/index.js';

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

class PeerUserSync extends PeerSyncBase {
  getDeletes(range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('user_audit'), sql.ref('user_audit.id'), range)
      .select(['user_audit.id', 'user_audit.userId'])
      .stream();
  }

  /** Local users, and shadow users of other instances who appear in a scope album. */
  getUpserts(peer: string, range: PeerSyncRange) {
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
        'fedimmich_shadow_user.remoteId',
      ])
      .where((eb) =>
        eb.or([
          eb('fedimmich_shadow_user.userId', 'is', null),
          eb.and([
            eb('fedimmich_shadow_user.instance', '<>', peer),
            eb('user.id', 'in', this.appearing(peer, range.nowId)),
          ]),
        ]),
      )
      .stream();
  }

  /** Members of scope albums and owners of their assets. */
  private appearing(peer: string, nowId: string) {
    const scope = this.scope(peer, nowId);
    return this.db
      .selectFrom('album_user')
      .select('album_user.userId')
      .where('album_user.albumId', 'in', scope)
      .union(
        this.db
          .selectFrom('album_asset')
          .innerJoin('asset', 'asset.id', 'album_asset.assetId')
          .select('asset.ownerId as userId')
          .where('album_asset.albumId', 'in', scope),
      );
  }
}

class PeerAlbumSync extends PeerSyncBase {
  async inScope(peer: string, albumId: string): Promise<boolean> {
    const row = await this.peerMembers(peer)
      .select('member.albumId')
      .where('member.albumId', '=', albumId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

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
      .innerJoin('album_user as owner', (join) =>
        join.onRef('owner.albumId', '=', 'album.id').on('owner.role', '=', AlbumUserRole.Owner),
      )
      .leftJoin('fedimmich_remote_asset', 'fedimmich_remote_asset.assetId', 'album.albumThumbnailAssetId')
      .select([
        'album.id',
        'owner.userId as ownerId',
        'album.albumName',
        'album.description',
        'album.createdAt',
        'album.updatedAt',
        'album.albumThumbnailAssetId',
        'album.isActivityEnabled',
        'album.order',
        'album.updateId',
        'fedimmich_remote_asset.remoteId as thumbnailRemoteId',
        'fedimmich_remote_asset.instance as thumbnailInstance',
      ])
      .where('album.id', 'in', this.scope(peer, range.nowId))
      .stream();
  }
}

class PeerMemberSync extends PeerSyncBase {
  getDeletes(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album_user_audit'), sql.ref('album_user_audit.id'), range)
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'album_user_audit.userId')
      .select([
        'album_user_audit.id',
        'album_user_audit.albumId',
        'album_user_audit.userId',
        'fedimmich_shadow_user.instance',
        'fedimmich_shadow_user.remoteId',
      ])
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
      .leftJoin('fedimmich_album_inviter', (join) =>
        join
          .onRef('fedimmich_album_inviter.albumId', '=', 'album_user.albumId')
          .onRef('fedimmich_album_inviter.userId', '=', 'album_user.userId'),
      )
      .leftJoin(
        'fedimmich_shadow_user as inviter_shadow_user',
        'inviter_shadow_user.userId',
        'fedimmich_album_inviter.inviterId',
      )
      .select([
        'album_user.albumId',
        'album_user.userId',
        'album_user.role',
        'album_user.updateId',
        'fedimmich_shadow_user.instance',
        'fedimmich_shadow_user.remoteId',
        'user.name',
        'fedimmich_album_inviter.inviterId',
        'inviter_shadow_user.instance as inviterInstance',
        'inviter_shadow_user.remoteId as inviterRemoteId',
      ]);
  }
}

class PeerLinkSync extends PeerSyncBase {
  getDeletes(peer: string, range: PeerSyncRange) {
    return this.inRange(this.db.selectFrom('album_asset_audit'), sql.ref('album_asset_audit.id'), range)
      .leftJoin('fedimmich_remote_asset', 'fedimmich_remote_asset.assetId', 'album_asset_audit.assetId')
      .select([
        'album_asset_audit.id',
        'album_asset_audit.albumId',
        'album_asset_audit.assetId',
        'fedimmich_remote_asset.instance',
        'fedimmich_remote_asset.remoteId',
      ])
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
      .leftJoin('fedimmich_remote_asset', 'fedimmich_remote_asset.assetId', 'album_asset.assetId')
      .select([
        'album_asset.albumId',
        'album_asset.assetId',
        'album_asset.updateId',
        'fedimmich_remote_asset.remoteId',
        'fedimmich_remote_asset.instance',
      ]);
  }
}
