import { Inject, Injectable } from '@nestjs/common';
import { AlbumResponseDto, UpdateAlbumDto } from 'src/dtos/album.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { AlbumService } from 'src/services/album.service.js';

/**
Immich's `AlbumService`, used in its place. A write to an album of another instance goes there first,
and is made to the local copy only once the home accepts it.
*/
@Injectable()
export class RoutedAlbumService extends AlbumService {
  // A property, so that the constructor stays Immich's.
  @Inject(AlbumWriteRouter) private router!: AlbumWriteRouter;

  override async update(auth: AuthDto, id: string, dto: UpdateAlbumDto): Promise<AlbumResponseDto> {
    const home = await this.router.homeOf(id);
    if (home) {
      const cover = dto.albumThumbnailAssetId ? await this.router.assetRef(dto.albumThumbnailAssetId) : undefined;
      await this.router.send(home, (peer) =>
        peer.updateAlbum(home.remoteId, {
          userId: auth.user.id,
          name: dto.albumName,
          description: dto.description,
          order: dto.order,
          isActivityEnabled: dto.isActivityEnabled,
          thumbnailAssetId: cover?.remoteId,
          thumbnailAssetInstance: cover?.instance,
        }),
      );
    }
    return super.update(auth, id, dto);
  }
}
