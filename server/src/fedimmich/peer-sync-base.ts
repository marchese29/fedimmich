import { Expression, Kysely, SelectQueryBuilder } from 'kysely';
import { AlbumUserRole } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

export type Tables = {
  fedimmich_shadow_user: { userId: string; instance: string; remoteId: string; handle: string };
  fedimmich_remote_asset: { assetId: string; instance: string; remoteId: string };
  fedimmich_remote_album: { albumId: string; home: string; remoteId: string };
  fedimmich_album_inviter: { albumId: string; userId: string; inviterId: string };
};

export type FedimmichDB = DB & Tables;

/** An object as its home knows it: the home instance, and the object's ID there. */
export type RemoteRef = { instance: string; remoteId: string };

export type PeerSyncRange = { nowId: string; after?: string };

export type PeerSyncBackfill = { nowId: string; albumId: string; upTo: string; after?: string };

export class PeerSyncBase {
  constructor(protected db: Kysely<FedimmichDB>) {}

  protected within<QB extends SelectQueryBuilder<any, any, any>>(
    qb: QB,
    column: Expression<string>,
    { nowId, after }: PeerSyncRange,
  ): QB {
    return qb.where(column, '<', nowId).$if(!!after, (qb) => qb.where(column, '>', after!)) as QB;
  }

  protected inRange<QB extends SelectQueryBuilder<any, any, any>>(
    qb: QB,
    column: Expression<string>,
    range: PeerSyncRange,
  ): QB {
    return this.within(qb, column, range).orderBy(column, 'asc') as QB;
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

  /** Memberships of the peer's users, before `nowId` if given, in albums whose owner is local. */
  protected peerMembers(peer: string, nowId?: string) {
    return this.db
      .selectFrom('album_user as member')
      .where('member.userId', 'in', this.peerUsers(peer))
      .$if(!!nowId, (qb) => qb.where('member.createId', '<', nowId!))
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

  /** Albums on this instance whose home is the peer. */
  protected homedAt(peer: string) {
    return this.db
      .selectFrom('fedimmich_remote_album')
      .select('fedimmich_remote_album.albumId')
      .where('fedimmich_remote_album.home', '=', peer);
  }
}
