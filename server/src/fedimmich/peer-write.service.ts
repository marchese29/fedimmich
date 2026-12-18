import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { localUserIdOf } from 'src/fedimmich/peer-album-handlers.js';
import { localAssetIdOf } from 'src/fedimmich/peer-asset-handlers.js';
import { AlbumAssetsRemove, AlbumMemberRemove, AlbumMemberUpdate, AlbumWrite } from 'src/fedimmich/peer-write.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';

type Refuse = (reason: string) => never;

/** Writes a peer makes to albums whose home is this instance, each as one of the peer's users. */
@Injectable()
export class PeerWriteService {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private userRepository: UserRepository,
    private shadowUserRepository: ShadowUserRepository,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private albumService: AlbumService,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerWriteService.name);
  }

  async updateAlbum(peer: string, albumId: string, write: AlbumWrite): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const { thumbnailAssetId: id, thumbnailAssetInstance: instance } = write;
    const albumThumbnailAssetId =
      id && instance ? await this.assetIdOf(instance, id, this.refusal(peer, albumId)) : undefined;

    // Immich's own refusal reaches the peer unchanged.
    await this.albumService.update(auth, albumId, {
      albumName: write.name,
      description: write.description,
      order: write.order,
      isActivityEnabled: write.isActivityEnabled,
      albumThumbnailAssetId,
    });
  }

  /** An asset not known here is skipped, as one that is not in the album is. */
  async removeAlbumAssets(peer: string, albumId: string, write: AlbumAssetsRemove): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const ids = await this.remoteAssetRepository.localIdsOf(
      this.db,
      write.assets.map(({ assetId, assetInstance }) => ({ instance: assetInstance, remoteId: assetId })),
    );
    // Even with no IDs, so that the album's own permission check runs.
    await this.albumService.removeAssets(auth, albumId, { ids });
  }

  async removeAlbumMember(peer: string, albumId: string, write: AlbumMemberRemove): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const userId = await this.userIdOf(write.member, this.refusal(peer, albumId));
    await this.albumService.removeUser(auth, albumId, userId);
  }

  async updateAlbumMember(peer: string, albumId: string, write: AlbumMemberUpdate): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const userId = await this.userIdOf(write.member, this.refusal(peer, albumId));
    await this.albumService.updateUser(auth, albumId, userId, { role: write.role });
  }

  /** Every refusal is the same `WriteRefusedException`; the reason is only logged. */
  private refusal(peer: string, albumId: string): Refuse {
    return (reason) => {
      this.logger.warn(`Refused ${peer} a write to album ${albumId}: ${reason}`);
      throw new WriteRefusedException();
    };
  }

  /** The peer's user a write acts as, on an album of this instance. */
  private async writer(peer: string, albumId: string, userId: string): Promise<AuthDto> {
    const refuse = this.refusal(peer, albumId);
    const auth = await this.actingUser(peer, userId, refuse);
    await this.checkHome(albumId, refuse);
    return auth;
  }

  private async userIdOf({ instance, userId }: { instance: string; userId: string }, refuse: Refuse): Promise<string> {
    const localId = await localUserIdOf(this.shadowUserRepository, this.db, instance, userId);
    return localId ?? refuse(`no user ${userId} of ${instance}`);
  }

  private async actingUser(peer: string, userId: string, refuse: Refuse): Promise<AuthDto> {
    const shadow = await this.shadowUserRepository.find(this.db, peer, userId);
    if (!shadow) {
      return refuse(`no user ${userId} of that instance`);
    }
    const user = await this.userRepository.get(shadow.userId, { withDeleted: false });
    return user ? { user } : refuse(`user ${userId} is deleted`);
  }

  private async checkHome(albumId: string, refuse: Refuse): Promise<void> {
    if (!z.uuid().safeParse(albumId).success || !(await this.remoteAlbumRepository.isLocal(this.db, albumId))) {
      refuse('not an album of this instance');
    }
  }

  private async assetIdOf(instance: string, id: string, refuse: Refuse): Promise<string> {
    const localId = await localAssetIdOf(this.remoteAssetRepository, this.db, instance, id);
    return localId ?? refuse(`no asset ${id} of ${instance}`);
  }
}
