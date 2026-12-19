import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { Permission } from 'src/enum.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerEffectRunner, type PeerEffectRunnerLike } from 'src/fedimmich/peer-effect-runner.js';
import {
  AlbumAssetsAdd,
  AlbumAssetsAddAnswer,
  AlbumAssetsRemove,
  AlbumMemberRemove,
  AlbumMemberUpdate,
  AlbumWrite,
} from 'src/fedimmich/peer-write.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository, keyOf } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { requireAccess } from 'src/utils/access.js';

type Refuse = (reason: string) => never;

/** Writes a peer makes to albums whose home is this instance, each as one of the peer's users. */
@Injectable()
export class PeerWriteService {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private shadowUserRepository: ShadowUserRepository,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private albumService: AlbumService,
    private accessRepository: AccessRepository,
    private peerAssetHandlers: PeerAssetHandlers,
    @Inject(PeerEffectRunner) private peerEffectRunner: PeerEffectRunnerLike,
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
    const found = await this.remoteAssetRepository.localIdsOf(
      this.db,
      write.assets.map(({ assetId, assetInstance }) => ({ instance: assetInstance, remoteId: assetId })),
    );
    const ids = found.map(({ localId }) => localId);
    // Even with no IDs, so that the album's own permission check runs.
    await this.albumService.removeAssets(auth, albumId, { ids });
  }

  /**
  Stores the lines, then adds the assets the peer named. A request entry the home cannot add answers
  `not_found`: no line stored it, or the handler skipped it.
  */
  async addAlbumAssets(peer: string, albumId: string, write: AlbumAssetsAdd): Promise<AlbumAssetsAddAnswer> {
    const auth = await this.writer(peer, albumId, write.userId);
    // Before any line is stored, so that a viewer cannot plant asset rows.
    await requireAccess(this.accessRepository, { auth, permission: Permission.AlbumAssetCreate, ids: [albumId] });

    const refuse = this.refusal(peer, albumId);
    for (const { id, ownerInstance, ownerId } of write.lines) {
      if (ownerInstance !== peer || ownerId !== write.userId) {
        refuse(`asset ${id} is not the acting user's own`);
      }
    }

    if (write.lines.length > 0) {
      const effects = await this.db
        .transaction()
        .execute((trx) => this.peerAssetHandlers.asset.apply(trx, peer, write.lines));
      await this.peerEffectRunner.forResponse().run(effects);
    }

    const found = await this.remoteAssetRepository.localIdsOf(
      this.db,
      write.assets.map(({ assetId, assetInstance }) => ({ instance: assetInstance, remoteId: assetId })),
    );
    const localIds = new Map(found.map(({ instance, remoteId, localId }) => [keyOf(instance, remoteId), localId]));
    const ids = [...new Set(localIds.values())];
    const added = ids.length > 0 ? await this.albumService.addAssets(auth, albumId, { ids }) : [];
    const resultOf = new Map(added.map((result) => [result.id, result]));

    return {
      results: write.assets.map(({ assetId, assetInstance }) => {
        const localId = localIds.get(keyOf(assetInstance, assetId));
        const result = localId === undefined ? undefined : resultOf.get(localId);
        return result
          ? { success: result.success, error: result.error }
          : { success: false, error: BulkIdErrorReason.NOT_FOUND };
      }),
    };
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
    const user = await this.shadowUserRepository.findUser(this.db, { instance, userId });
    return user?.userId ?? refuse(`no user ${userId} of ${instance}`);
  }

  private async actingUser(peer: string, userId: string, refuse: Refuse): Promise<AuthDto> {
    const found = await this.shadowUserRepository.findAuthUser(this.db, peer, userId);
    if (!found) {
      return refuse(`no user ${userId} of that instance`);
    }
    return found.deletedAt ? refuse(`user ${userId} is deleted`) : { user: found.user };
  }

  private async checkHome(albumId: string, refuse: Refuse): Promise<void> {
    if (!z.uuid().safeParse(albumId).success || !(await this.remoteAlbumRepository.isLocal(this.db, albumId))) {
      refuse('not an album of this instance');
    }
  }

  private async assetIdOf(instance: string, id: string, refuse: Refuse): Promise<string> {
    const [found] = await this.remoteAssetRepository.localIdsOf(this.db, [{ instance, remoteId: id }]);
    return found?.localId ?? refuse(`no asset ${id} of ${instance}`);
  }
}
