import { Inject, Injectable } from '@nestjs/common';
import { chunk } from 'lodash-es';
import { AlbumResponseDto, UpdateAlbumDto, UpdateAlbumUserDto } from 'src/dtos/album.dto.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { MAX_ASSETS_PER_WRITE } from 'src/fedimmich/peer-write.js';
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

  /** A selection goes in requests of a bounded size. A failure part-way keeps what was already removed. */
  override async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    const home = await this.router.homeOf(id);
    if (!home) {
      return super.removeAssets(auth, id, dto);
    }
    const results: BulkIdResponseDto[] = [];
    for (const ids of chunk(dto.ids, MAX_ASSETS_PER_WRITE)) {
      const refs = await this.router.assetRefs(ids);
      await this.router.send(home, (peer) =>
        peer.removeAlbumAssets(home.remoteId, {
          userId: auth.user.id,
          assets: refs.map(({ instance, remoteId }) => ({ assetId: remoteId, assetInstance: instance })),
        }),
      );
      results.push(...(await super.removeAssets(auth, id, { ids })));
    }
    return results;
  }

  // The pull may change the copy's members before the home answers, so the copy is changed
  // with `albumUserRepository`, which does nothing for a row that is gone, not with `super`.
  override async removeUser(auth: AuthDto, id: string, userId: string | 'me'): Promise<void> {
    const home = await this.router.homeOf(id);
    if (!home) {
      return super.removeUser(auth, id, userId);
    }
    const memberId = userId === 'me' ? auth.user.id : userId;
    const member = await this.router.userRef(memberId);
    await this.router.send(home, (peer) =>
      peer.removeAlbumMember(home.remoteId, {
        userId: auth.user.id,
        member: { userId: member.remoteId, instance: member.instance },
      }),
    );
    await this.albumUserRepository.delete({ albumId: id, userId: memberId });
  }

  override async updateUser(auth: AuthDto, id: string, userId: string, dto: UpdateAlbumUserDto): Promise<void> {
    const home = await this.router.homeOf(id);
    if (!home) {
      return super.updateUser(auth, id, userId, dto);
    }
    const member = await this.router.userRef(userId);
    await this.router.send(home, (peer) =>
      peer.updateAlbumMember(home.remoteId, {
        userId: auth.user.id,
        member: { userId: member.remoteId, instance: member.instance },
        role: dto.role,
      }),
    );
    await this.albumUserRepository.update({ albumId: id, userId }, { role: dto.role });
  }
}
