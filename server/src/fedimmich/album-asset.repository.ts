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
}
