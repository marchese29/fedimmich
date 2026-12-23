import { Injectable } from '@nestjs/common';
import { AlbumUserRole } from 'src/enum.js';
import type { PeerEffect } from 'src/fedimmich/peer-effect-runner.js';
import { LineHandler, eachLine } from 'src/fedimmich/peer-sync-applier.js';
import { AlbumLine, MemberDeleteLine, MemberLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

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
    apply: eachLine(async (trx, peer, line) => {
      const skip = (reason: string) => this.logger.debug(`Skipping ${peer} album ${line.id}: ${reason}`);

      // The owner is the home's user, so a peer cannot give an album to another instance's user.
      const owner = await this.shadowUserRepository.find(trx, peer, line.ownerId);
      if (!owner) {
        return skip('owner not known');
      }

      // Found by the peer as home, so a peer cannot name another home's album.
      const album = await this.remoteAlbumRepository.find(trx, peer, line.id);

      // Immich has no ownership transfer, so ownership is never moved.
      if (album && album.ownerId !== owner.userId) {
        return skip('album has another owner');
      }

      const { thumbnailAssetId: assetId, thumbnailAssetInstance: assetInstance } = line;
      const cover = assetId && assetInstance ? { assetId, assetInstance } : undefined;
      const covers = await this.remoteAssetRepository.localIdsOf(trx, cover ? [cover] : []);
      const albumThumbnailAssetId = cover && covers.get(cover);

      const input = {
        remoteId: line.id,
        ownerId: owner.userId,
        albumName: line.name,
        description: line.description,
        createdAt: new Date(line.createdAt),
        updatedAt: new Date(line.updatedAt),
        albumThumbnailAssetId: albumThumbnailAssetId ?? null,
        isActivityEnabled: line.isActivityEnabled,
        order: line.order,
      };
      if (album) {
        await this.remoteAlbumRepository.update(trx, album, input);
        return { type: 'albumChanged', albumId: album.id, listChanged: false, userIds: [] };
      }
      const albumId = await this.remoteAlbumRepository.create(trx, peer, input);
      return { type: 'albumChanged', albumId, listChanged: true, userIds: [] };
    }),
  };

  member: LineHandler<MemberLine> = {
    apply: eachLine(async (trx, peer, line) => {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping member ${line.userId}@${line.instance} of ${peer} album ${line.albumId}: ${reason}`,
        );

      const album = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!album) {
        return skip('album not known');
      }

      const user = await this.shadowUserRepository.findUser(trx, { instance: line.instance, userId: line.userId });
      if (!user) {
        return skip('user not known');
      }

      // The owner is set by the `album` line, and Immich has no ownership transfer.
      if (line.role === AlbumUserRole.Owner) {
        return album.ownerId === user.userId
          ? { type: 'albumChanged', albumId: album.id, listChanged: false, userIds: [] }
          : skip('album has another owner');
      }
      if (album.ownerId === user.userId) {
        return skip('owner cannot be demoted');
      }

      const isNew = await this.remoteAlbumRepository.addMember(trx, album, user.userId, line.role);
      const changed: PeerEffect = { type: 'albumChanged', albumId: album.id, listChanged: user.isLocal, userIds: [] };
      if (!isNew || !user.isLocal) {
        return changed;
      }
      const { inviterId, inviterInstance } = line;
      const inviter =
        inviterId && inviterInstance
          ? await this.shadowUserRepository.findUser(trx, { instance: inviterInstance, userId: inviterId })
          : undefined;
      return [changed, { type: 'invite', albumId: album.id, userId: user.userId, inviterId: inviter?.userId }];
    }),
  };

  albumDelete: LineHandler<{ albumId: string }> = {
    apply: eachLine(async (trx, peer, line) => {
      // Found by the peer as home, so a peer cannot delete another home's album.
      const album = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!album) {
        this.logger.debug(`Skipping delete of ${peer} album ${line.albumId}: album not known`);
        return;
      }
      // Read before the delete, which removes the members.
      const userIds = await this.remoteAlbumRepository.getLocalMemberIds(trx, album.id);
      await this.remoteAlbumRepository.delete(trx, album.id);
      return { type: 'albumDeleted', albumId: album.id, userIds };
    }),
  };

  memberDelete: LineHandler<MemberDeleteLine> = {
    apply: eachLine(async (trx, peer, line) => {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping removal of ${line.userId}@${line.instance} from ${peer} album ${line.albumId}: ${reason}`,
        );

      const album = await this.remoteAlbumRepository.find(trx, peer, line.albumId);
      if (!album) {
        return skip('album not known');
      }

      const user = await this.shadowUserRepository.findUser(trx, { instance: line.instance, userId: line.userId });
      if (!user) {
        return skip('user not known');
      }

      // Immich never removes an owner, and its trigger would delete the album.
      if (album.ownerId === user.userId) {
        return skip('owner cannot be removed');
      }

      await this.remoteAlbumRepository.removeMember(trx, album.id, user.userId);
      return {
        type: 'albumChanged',
        albumId: album.id,
        listChanged: user.isLocal,
        userIds: user.isLocal ? [user.userId] : [],
      };
    }),
  };
}
