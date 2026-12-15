import { HttpException, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { findHeldAsset } from 'src/fedimmich/peer-asset-handlers.js';
import { AlbumWrite } from 'src/fedimmich/peer-write.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';

type Refuse = (reason: string, message?: string) => never;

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
    const refuse = this.refusal(peer, albumId);
    const auth = await this.actingUser(peer, write.userId, refuse);
    await this.checkHome(albumId, refuse);
    const { thumbnailAssetId: id, thumbnailAssetInstance: instance } = write;
    const albumThumbnailAssetId = id && instance ? await this.heldAsset(instance, id, refuse) : undefined;

    await this.asUser(refuse, () =>
      this.albums.update(auth, albumId, {
        albumName: write.name,
        description: write.description,
        order: write.order,
        isActivityEnabled: write.isActivityEnabled,
        albumThumbnailAssetId,
      }),
    );
  }

  /** The reason is only logged. The caller sees `message`, which defaults to one fixed text. */
  private refusal(peer: string, albumId: string): Refuse {
    return (reason, message) => {
      this.logger.warn(`Refused ${peer} a write to album ${albumId}: ${reason}`);
      throw new WriteRefusedException(message);
    };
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

  /** Runs one of Immich's services, whose own refusal is passed on with its message. */
  private async asUser<T>(refuse: Refuse, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        return refuse(error.message, error.message);
      }
      throw error;
    }
  }
}
