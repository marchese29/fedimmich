import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AlbumUserRole } from 'src/enum.js';
import { isThisInstance } from 'src/fedimmich/config.js';
import { localAssetIdOf } from 'src/fedimmich/peer-asset-handlers.js';
import { LineHandler } from 'src/fedimmich/peer-sync-applier.js';
import { AlbumLine, MemberDeleteLine, MemberLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** The local ID of a user: this instance's own, or the shadow user of `instance`'s. */
export const localUserIdOf = async (
  shadowUsers: ShadowUserRepository,
  trx: Kysely<DB>,
  instance: string,
  userId: string,
): Promise<string | undefined> => {
  if (isThisInstance(instance)) {
    return (await shadowUsers.isLocal(trx, userId)) ? userId : undefined;
  }
  const shadow = await shadowUsers.find(trx, instance, userId);
  return shadow?.userId;
};

/** `album` and `member` lines and their removals, under the design's authority rule. A line that fails it is skipped. */
@Injectable()
export class PeerAlbumHandlers {
  constructor(
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private shadowUserRepository: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAlbumHandlers.name);
  }

  album: LineHandler<AlbumLine> = {
    apply: async (trx, peer, line) => {
      const skip = (reason: string) => this.logger.debug(`Skipping ${peer} album ${line.id}: ${reason}`);

      // The owner is the home's user, so a peer cannot give an album to another instance's user.
      const owner = await this.shadowUserRepository.find(trx, peer, line.ownerId);
      if (!owner) {
        return skip('owner not known');
      }

      // Found by the peer as home, so a peer cannot name another home's album.
      const albumId = await this.remoteAlbumRepository.find(trx, peer, line.id);

      // Immich has no ownership transfer, so ownership is never moved.
      if (albumId && (await this.remoteAlbumRepository.getOwner(trx, albumId)) !== owner.userId) {
        return skip('album has another owner');
      }

      const { thumbnailAssetId: thumbnail, thumbnailAssetInstance: instance } = line;
      const albumThumbnailAssetId =
        thumbnail && instance ? await localAssetIdOf(this.remoteAssetRepository, trx, instance, thumbnail) : undefined;

      await this.remoteAlbumRepository.upsert(trx, peer, {
        remoteId: line.id,
        ownerId: owner.userId,
        albumName: line.name,
        description: line.description,
        createdAt: new Date(line.createdAt),
        updatedAt: new Date(line.updatedAt),
        albumThumbnailAssetId: albumThumbnailAssetId ?? null,
        isActivityEnabled: line.isActivityEnabled,
        order: line.order,
      });
    },
  };

  member: LineHandler<MemberLine> = {
    apply: async (trx, peer, line) => {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping member ${line.userId}@${line.instance} of ${peer} album ${line.albumId}: ${reason}`,
        );

      const albumId = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!albumId) {
        return skip('album not known');
      }

      const userId = await localUserIdOf(this.shadowUserRepository, trx, line.instance, line.userId);
      if (!userId) {
        return skip('user not known');
      }

      // The owner is set by the `album` line, and Immich has no ownership transfer.
      const owner = await this.remoteAlbumRepository.getOwner(trx, albumId);
      if (line.role === AlbumUserRole.Owner) {
        return owner === userId ? undefined : skip('album has another owner');
      }
      if (owner === userId) {
        return skip('owner cannot be demoted');
      }

      const isNew = !(await this.remoteAlbumRepository.hasMember(trx, albumId, userId));
      await this.remoteAlbumRepository.upsertMember(trx, albumId, userId, line.role);
      if (isNew && (await this.shadowUserRepository.isLocal(trx, userId))) {
        return { type: 'invite', albumId, userId };
      }
    },
  };

  albumDelete: LineHandler<{ albumId: string }> = {
    apply: async (trx, peer, line) => {
      // Found by the peer as home, so a peer cannot delete another home's album.
      const albumId = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!albumId) {
        this.logger.debug(`Skipping delete of ${peer} album ${line.albumId}: album not known`);
        return;
      }
      await this.remoteAlbumRepository.delete(trx, albumId);
    },
  };

  memberDelete: LineHandler<MemberDeleteLine> = {
    apply: async (trx, peer, line) => {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping removal of ${line.userId}@${line.instance} from ${peer} album ${line.albumId}: ${reason}`,
        );

      const albumId = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!albumId) {
        return skip('album not known');
      }

      const userId = await localUserIdOf(this.shadowUserRepository, trx, line.instance, line.userId);
      if (!userId) {
        return skip('user not known');
      }

      // Immich never removes an owner, and its trigger would delete the album.
      if ((await this.remoteAlbumRepository.getOwner(trx, albumId)) === userId) {
        return skip('owner cannot be removed');
      }

      await this.remoteAlbumRepository.removeMember(trx, albumId, userId);
    },
  };
}
