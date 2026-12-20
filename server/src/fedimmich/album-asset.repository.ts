import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_shadow_user: { userId: string };
};

@Injectable()
export class AlbumAssetRepository {
  private db: Kysely<DB & Tables>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** As Immich's album access: in the album, or the video of a live photo that is; not trashed, owned locally. */
  async getSharedOriginalPath(albumId: string, assetId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('asset')
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'asset.ownerId')
      .select('asset.originalPath')
      .where('asset.id', '=', assetId)
      .where('asset.deletedAt', 'is', null)
      .where('fedimmich_shadow_user.userId', 'is', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_asset')
            .innerJoin('album', 'album.id', 'album_asset.albumId')
            .innerJoin('asset as linked', 'linked.id', 'album_asset.assetId')
            .where('album.id', '=', albumId)
            .where('album.deletedAt', 'is', null)
            .where('linked.deletedAt', 'is', null)
            .where((eb) =>
              eb.or([eb('linked.id', '=', eb.ref('asset.id')), eb('linked.livePhotoVideoId', '=', eb.ref('asset.id'))]),
            ),
        ),
      )
      .executeTakeFirst();
    return row?.originalPath;
  }

  /** The assets that a user of another instance owns, where that user is not one of `memberIds`. */
  async getRemoteAssetIdsOfNonMembers(assetIds: string[], memberIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .innerJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'asset.ownerId')
      .select('asset.id')
      .where('asset.id', 'in', assetIds)
      .$if(memberIds.length > 0, (qb) => qb.where('asset.ownerId', 'not in', memberIds))
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  /** For each album that refuses any, the assets of users of another instance who are not its members. */
  async getRemoteAssetIdsOfNonMembersByAlbum(
    albumIds: string[],
    assetIds: string[],
  ): Promise<Map<string, Set<string>>> {
    if (albumIds.length === 0 || assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('album')
      .crossJoin('asset')
      .innerJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'asset.ownerId')
      .select((eb) => ['album.id as albumId', eb.fn.agg<string[]>('array_agg', ['asset.id']).as('assetIds')])
      .where('album.id', 'in', albumIds)
      .where('asset.id', 'in', assetIds)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('album_user')
              .select('album_user.userId')
              .whereRef('album_user.albumId', '=', 'album.id')
              .whereRef('album_user.userId', '=', 'asset.ownerId'),
          ),
        ),
      )
      .groupBy('album.id')
      .execute();
    return new Map(rows.map(({ albumId, assetIds }) => [albumId, new Set(assetIds)]));
  }

  async removeAssetsOwnedBy(albumId: string, ownerId: string): Promise<void> {
    await this.db
      .deleteFrom('album_asset')
      .where('album_asset.albumId', '=', albumId)
      .where('album_asset.assetId', 'in', (eb) =>
        eb.selectFrom('asset').select('asset.id').where('asset.ownerId', '=', ownerId),
      )
      .execute();
  }
}
