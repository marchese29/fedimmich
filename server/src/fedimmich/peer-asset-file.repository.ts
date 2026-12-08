import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AssetFileType } from 'src/enum.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_shadow_user: { userId: string };
  fedimmich_remote_album: { albumId: string };
};

/** The lookups behind serving an asset's file to a grant holder. */
@Injectable()
export class PeerAssetFileRepository {
  private db: Kysely<DB & Tables>;

  constructor(
    @InjectKysely() db: Kysely<DB>,
    private remoteAlbums: RemoteAlbumRepository,
  ) {
    this.db = db.withTables<Tables>();
  }

  /** The local ID of `issuer`'s album `album`: the album itself if this instance is the issuer and its home. */
  async findAlbum(issuer: string, album: string, thisInstance: string): Promise<string | undefined> {
    if (issuer !== thisInstance) {
      return this.remoteAlbums.find(this.db, issuer, album);
    }
    const remote = await this.db
      .selectFrom('fedimmich_remote_album')
      .select('albumId')
      .where('albumId', '=', album)
      .executeTakeFirst();
    return remote ? undefined : album;
  }

  /** As Immich's album access: in the album, or the video of a live photo that is; not trashed, owned locally. */
  findAsset(albumId: string, assetId: string): Promise<{ originalPath: string } | undefined> {
    return this.db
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
  }

  async findFilePath(assetId: string, type: AssetFileType, isEdited: boolean): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('asset_file')
      .select('path')
      .where('assetId', '=', assetId)
      .where('type', '=', type)
      .where('isEdited', '=', isEdited)
      .executeTakeFirst();
    return row?.path;
  }
}
