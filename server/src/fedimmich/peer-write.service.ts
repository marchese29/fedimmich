import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { Permission } from 'src/enum.js';
import { PeerActor, type Refuse } from 'src/fedimmich/peer-actor.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerEffectRunner, type PeerEffectRunnerLike } from 'src/fedimmich/peer-effect-runner.js';
import {
  AlbumAssetsAdd,
  AlbumAssetsAddAnswer,
  AlbumAssetsRemove,
  AlbumMemberRemove,
  AlbumMemberUpdate,
  AlbumMembersAdd,
  AlbumWrite,
} from 'src/fedimmich/peer-write.js';
import { AssetOrigin, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { requireAccess } from 'src/utils/access.js';

/** Writes a peer makes to albums whose home is this instance, each as one of the peer's users. */
@Injectable()
export class PeerWriteService {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private peerActor: PeerActor,
    private shadowUserRepository: ShadowUserRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private albumService: AlbumService,
    private accessRepository: AccessRepository,
    private peerAssetHandlers: PeerAssetHandlers,
    @Inject(PeerEffectRunner) private peerEffectRunner: PeerEffectRunnerLike,
  ) {}

  async updateAlbum(peer: string, albumId: string, write: AlbumWrite): Promise<void> {
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    const { thumbnailAssetId: assetId, thumbnailAssetInstance: assetInstance } = write;
    const albumThumbnailAssetId =
      assetId && assetInstance
        ? await this.assetIdOf({ assetId, assetInstance }, this.peerActor.refusal(peer, albumId))
        : undefined;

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
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    const localIds = await this.remoteAssetRepository.localIdsOf(this.db, write.assets);
    const ids = localIds.ids();
    // Even with no IDs, so that the album's own permission check runs.
    await this.albumService.removeAssets(auth, albumId, { ids });
  }

  /**
  Stores the lines, then adds the assets the peer named. A request entry the home cannot add answers
  `not_found`: no line stored it, or the handler skipped it.
  */
  async addAlbumAssets(peer: string, albumId: string, write: AlbumAssetsAdd): Promise<AlbumAssetsAddAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    // Before any line is stored, so that a viewer cannot plant asset rows.
    await requireAccess(this.accessRepository, { auth, permission: Permission.AlbumAssetCreate, ids: [albumId] });

    const refuse = this.peerActor.refusal(peer, albumId);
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

    const localIds = await this.remoteAssetRepository.localIdsOf(this.db, write.assets);
    const ids = localIds.ids();
    const added = ids.length > 0 ? await this.albumService.addAssets(auth, albumId, { ids }) : [];
    const resultOf = new Map(added.map((result) => [result.id, result]));

    return {
      results: write.assets.map((asset) => {
        const localId = localIds.get(asset);
        const result = localId === undefined ? undefined : resultOf.get(localId);
        return result
          ? { success: result.success, error: result.error }
          : { success: false, error: BulkIdErrorReason.NOT_FOUND };
      }),
    };
  }

  /** Adds no one unless every member named is known here. */
  async addAlbumMembers(peer: string, albumId: string, write: AlbumMembersAdd): Promise<void> {
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    // Before the members are looked up, so that a viewer cannot learn which users are known here.
    await requireAccess(this.accessRepository, { auth, permission: Permission.AlbumShare, ids: [albumId] });

    const refuse = this.peerActor.refusal(peer, albumId);
    const users = await this.shadowUserRepository.findUsers(write.members);
    const albumUsers = write.members.map((member) => ({
      userId: users.get(member)?.id ?? refuse(`no user ${member.userId} of ${member.instance}`),
      role: member.role,
    }));
    await this.albumService.addUsers(auth, albumId, { albumUsers });
  }

  async removeAlbumMember(peer: string, albumId: string, write: AlbumMemberRemove): Promise<void> {
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    const userId = await this.userIdOf(write.member, this.peerActor.refusal(peer, albumId));
    await this.albumService.removeUser(auth, albumId, userId);
  }

  async updateAlbumMember(peer: string, albumId: string, write: AlbumMemberUpdate): Promise<void> {
    const auth = await this.peerActor.authorize(peer, albumId, write.userId);
    const userId = await this.userIdOf(write.member, this.peerActor.refusal(peer, albumId));
    await this.albumService.updateUser(auth, albumId, userId, { role: write.role });
  }

  private async userIdOf({ instance, userId }: { instance: string; userId: string }, refuse: Refuse): Promise<string> {
    const user = await this.shadowUserRepository.findUser(this.db, { instance, userId });
    return user?.userId ?? refuse(`no user ${userId} of ${instance}`);
  }

  private async assetIdOf(origin: AssetOrigin, refuse: Refuse): Promise<string> {
    const localIds = await this.remoteAssetRepository.localIdsOf(this.db, [origin]);
    return localIds.get(origin) ?? refuse(`no asset ${origin.assetId} of ${origin.assetInstance}`);
  }
}
