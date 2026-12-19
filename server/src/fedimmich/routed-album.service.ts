import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumResponseDto, UpdateAlbumDto, UpdateAlbumUserDto } from 'src/dtos/album.dto.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { MAX_ASSETS_PER_WRITE } from 'src/fedimmich/peer-write.js';
import { AssetOrigin, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';

/**
Immich's `AlbumService`, used in its place. A write to an album of another instance goes there first,
and is made to the local copy only once the home accepts it.
*/
@Injectable()
export class RoutedAlbumService extends AlbumService {
  // Properties, so that the constructor stays Immich's.
  @Inject(AlbumWriteRouter) private albumWriteRouter!: AlbumWriteRouter;
  @InjectKysely() private db!: Kysely<DB>;
  @Inject(RemoteAssetRepository) private remoteAssetRepository!: RemoteAssetRepository;

  override async update(auth: AuthDto, id: string, dto: UpdateAlbumDto): Promise<AlbumResponseDto> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (home) {
      const coverId = dto.albumThumbnailAssetId;
      const origins = coverId
        ? await this.remoteAssetRepository.originsOf(this.db, [coverId])
        : new Map<string, AssetOrigin>();
      const cover = coverId ? origins.get(coverId) : undefined;
      // A cover that names no asset is refused by `super.update`, so the home is not changed.
      if (!coverId || cover) {
        await this.albumWriteRouter.send(home, (peer) =>
          peer.updateAlbum(home.remoteId, {
            userId: auth.user.id,
            name: dto.albumName,
            description: dto.description,
            order: dto.order,
            isActivityEnabled: dto.isActivityEnabled,
            thumbnailAssetId: cover?.assetId,
            thumbnailAssetInstance: cover?.assetInstance,
          }),
        );
      }
    }
    return super.update(auth, id, dto);
  }

  /** A selection goes in requests of a bounded size. A failure part-way keeps what was already removed. */
  override async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return super.removeAssets(auth, id, dto);
    }
    const results: BulkIdResponseDto[] = [];
    for (const ids of chunk(dto.ids, MAX_ASSETS_PER_WRITE)) {
      const origins = await this.remoteAssetRepository.originsOf(this.db, ids);
      const assets = ids.flatMap((assetId) => origins.get(assetId) ?? []);
      if (assets.length > 0) {
        await this.albumWriteRouter.send(home, (peer) =>
          peer.removeAlbumAssets(home.remoteId, { userId: auth.user.id, assets }),
        );
      }
      results.push(...(await super.removeAssets(auth, id, { ids })));
    }
    return results;
  }

  // The pull may change the copy's members before the home answers, so the copy is changed
  // with `albumUserRepository`, which does nothing for a row that is gone, not with `super`.
  override async removeUser(auth: AuthDto, id: string, userId: string | 'me'): Promise<void> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return super.removeUser(auth, id, userId);
    }
    const memberId = userId === 'me' ? auth.user.id : userId;
    const member = await this.shadowUserRepository.originOf(memberId);
    await this.albumWriteRouter.send(home, (peer) =>
      peer.removeAlbumMember(home.remoteId, { userId: auth.user.id, member }),
    );
    await this.albumUserRepository.delete({ albumId: id, userId: memberId });
  }

  override async updateUser(auth: AuthDto, id: string, userId: string, dto: UpdateAlbumUserDto): Promise<void> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return super.updateUser(auth, id, userId, dto);
    }
    const member = await this.shadowUserRepository.originOf(userId);
    await this.albumWriteRouter.send(home, (peer) =>
      peer.updateAlbumMember(home.remoteId, { userId: auth.user.id, member, role: dto.role }),
    );
    await this.albumUserRepository.update({ albumId: id, userId }, { role: dto.role });
  }
}
