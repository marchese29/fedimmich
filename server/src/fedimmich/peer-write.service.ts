import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { findHeldUser } from 'src/fedimmich/peer-album-handlers.js';
import { findHeldAsset } from 'src/fedimmich/peer-asset-handlers.js';
import {
  AlbumAssetsRemove,
  AlbumMemberRemove,
  AlbumMemberUpdate,
  AlbumWrite,
  AssetWriteResult,
} from 'src/fedimmich/peer-write.js';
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
    private users: UserRepository,
    private shadowUsers: ShadowUserRepository,
    private remoteAlbums: RemoteAlbumRepository,
    private remoteAssets: RemoteAssetRepository,
    private albums: AlbumService,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerWriteService.name);
  }

  async updateAlbum(peer: string, albumId: string, write: AlbumWrite): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const { thumbnailAssetId: id, thumbnailAssetInstance: instance } = write;
    const albumThumbnailAssetId =
      id && instance ? await this.heldAsset(instance, id, this.refusal(peer, albumId)) : undefined;

    // Immich's own refusal reaches the peer unchanged.
    await this.albums.update(auth, albumId, {
      albumName: write.name,
      description: write.description,
      order: write.order,
      isActivityEnabled: write.isActivityEnabled,
      albumThumbnailAssetId,
    });
  }

  /** An asset not held here is `not_found`, as one that is not in the album is. */
  async removeAssets(peer: string, albumId: string, write: AlbumAssetsRemove): Promise<AssetWriteResult[]> {
    const auth = await this.writer(peer, albumId, write.userId);
    const held = await this.remoteAssets.findHeld(
      this.db,
      write.assets.map(({ assetId, assetInstance }) => ({ instance: assetInstance, remoteId: assetId })),
    );

    const ids = held.filter((id) => id !== undefined);
    const results = ids.length > 0 ? await this.albums.removeAssets(auth, albumId, { ids }) : [];

    // Immich answers one result per ID, in order.
    let next = 0;
    return held.map((id) => {
      if (id === undefined) {
        return { success: false, error: BulkIdErrorReason.NOT_FOUND };
      }
      const { success, error } = results[next++];
      return { success, error };
    });
  }

  async removeMember(peer: string, albumId: string, write: AlbumMemberRemove): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const userId = await this.heldUser(write.member, this.refusal(peer, albumId));
    await this.albums.removeUser(auth, albumId, userId);
  }

  async updateMember(peer: string, albumId: string, write: AlbumMemberUpdate): Promise<void> {
    const auth = await this.writer(peer, albumId, write.userId);
    const userId = await this.heldUser(write.member, this.refusal(peer, albumId));
    await this.albums.updateUser(auth, albumId, userId, { role: write.role });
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

  private async heldUser({ instance, userId }: { instance: string; userId: string }, refuse: Refuse): Promise<string> {
    const localId = await findHeldUser(this.shadowUsers, this.db, instance, userId);
    return localId ?? refuse(`no user ${userId} of ${instance}`);
  }

  private async actingUser(peer: string, userId: string, refuse: Refuse): Promise<AuthDto> {
    const shadow = await this.shadowUsers.find(this.db, peer, userId);
    if (!shadow) {
      return refuse(`no user ${userId} of that instance`);
    }
    const user = await this.users.get(shadow.userId, { withDeleted: false });
    return user ? { user } : refuse(`user ${userId} is deleted`);
  }

  private async checkHome(albumId: string, refuse: Refuse): Promise<void> {
    if (!z.uuid().safeParse(albumId).success || !(await this.remoteAlbums.isLocal(this.db, albumId))) {
      refuse('not an album of this instance');
    }
  }

  private async heldAsset(instance: string, id: string, refuse: Refuse): Promise<string> {
    const localId = await findHeldAsset(this.remoteAssets, this.db, instance, id);
    return localId ?? refuse(`no asset ${id} of ${instance}`);
  }
}
