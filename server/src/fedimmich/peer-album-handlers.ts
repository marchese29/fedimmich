import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AlbumUserRole } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { findHeldAsset } from 'src/fedimmich/peer-asset-handlers.js';
import { LineHandler } from 'src/fedimmich/peer-sync-applier.js';
import { AlbumLine, MemberLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** `album` and `member` lines, under the design's authority rule. A line that fails it is skipped. */
@Injectable()
export class PeerAlbumHandlers {
  constructor(
    private remoteAlbums: RemoteAlbumRepository,
    private remoteAssets: RemoteAssetRepository,
    private shadowUsers: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAlbumHandlers.name);
  }

  // Found by the peer as home, so a peer cannot name another home's album.
  album: LineHandler<AlbumLine> = {
    apply: async (trx, peer, line) => {
      const { thumbnailAssetId: thumbnail, thumbnailAssetInstance: instance } = line;
      const albumThumbnailAssetId =
        thumbnail && instance ? await findHeldAsset(this.remoteAssets, trx, instance, thumbnail) : undefined;

      await this.remoteAlbums.upsert(trx, peer, {
        remoteId: line.id,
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

      const albumId = await this.remoteAlbums.find(trx, peer, line.albumId);
      if (!albumId) {
        return skip('album not held');
      }

      const userId = await this.findUser(trx, line);
      if (!userId) {
        return skip('user not held');
      }

      // Immich has no ownership transfer, so a second owner, or a demoted one, is a wrong claim.
      const owner = await this.remoteAlbums.getOwner(trx, albumId);
      if (line.role === AlbumUserRole.Owner) {
        if (line.instance !== peer) {
          return skip("owner is not the home's user");
        }
        if (owner !== undefined && owner !== userId) {
          return skip('album has another owner');
        }
      } else if (owner === userId) {
        return skip('owner cannot be demoted');
      }

      await this.remoteAlbums.upsertMember(trx, albumId, userId, line.role);
    },
  };

  private async findUser(trx: Kysely<DB>, { instance, userId }: MemberLine) {
    if (instance === parseFedimmichSettings().instanceName) {
      return (await this.shadowUsers.isLocal(trx, userId)) ? userId : undefined;
    }
    const shadow = await this.shadowUsers.find(trx, instance, userId);
    return shadow?.userId;
  }
}
