import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AssetEditParameters } from 'src/dtos/editing.dto.js';
import { AssetStatus } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { LineHandler } from 'src/fedimmich/peer-sync-applier.js';
import { AssetLine, LinkLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetInput, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { parseRemoteUri } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** The local ID of an asset held here: a local asset when `instance` is this one, else a remote asset of `instance`. */
export const findHeldAsset = async (
  remoteAssets: RemoteAssetRepository,
  trx: Kysely<DB>,
  instance: string,
  assetId: string,
): Promise<string | undefined> => {
  if (instance === parseFedimmichSettings().instanceName) {
    return (await remoteAssets.isLocal(trx, assetId)) ? assetId : undefined;
  }
  return remoteAssets.find(trx, instance, assetId);
};

const isAt = ({ ownerInstance, id }: AssetLine, path: string) => {
  const uri = parseRemoteUri(path);
  return uri.kind === 'asset' && uri.peer === ownerInstance && uri.assetId === id;
};

const toInput = (line: AssetLine, ownerId: string, livePhotoVideoId: string | null): RemoteAssetInput => {
  const date = (value: string | null) => (value === null ? null : new Date(value));
  const deletedAt = date(line.deletedAt);
  return {
    instance: line.ownerInstance,
    remoteId: line.id,
    asset: {
      ownerId,
      type: line.type,
      originalPath: line.originalPath,
      originalFileName: line.originalFileName,
      checksum: Buffer.from(line.checksum, 'base64'),
      checksumAlgorithm: line.checksumAlgorithm,
      thumbhash: line.thumbhash === null ? null : Buffer.from(line.thumbhash, 'base64'),
      fileCreatedAt: new Date(line.fileCreatedAt),
      fileModifiedAt: new Date(line.fileModifiedAt),
      localDateTime: new Date(line.localDateTime),
      createdAt: new Date(line.createdAt),
      duration: line.duration,
      width: line.width,
      height: line.height,
      visibility: line.visibility,
      deletedAt,
      status: deletedAt ? AssetStatus.Trashed : AssetStatus.Active,
      livePhotoVideoId,
    },
    exif: line.exif && {
      ...line.exif,
      dateTimeOriginal: date(line.exif.dateTimeOriginal),
      modifyDate: date(line.exif.modifyDate),
    },
    files: line.files,
    edits: line.edits.map(({ sequence, action, parameters }) => ({
      sequence,
      action,
      parameters: parameters as AssetEditParameters,
    })),
  };
};

/** `asset` and `link` lines, under the design's authority rule. A line that fails it is skipped. */
@Injectable()
export class PeerAssetHandlers {
  constructor(
    private remoteAlbums: RemoteAlbumRepository,
    private remoteAssets: RemoteAssetRepository,
    private shadowUsers: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAssetHandlers.name);
  }

  asset: LineHandler<AssetLine> = {
    apply: async (trx, peer, line) => {
      const { ownerInstance } = line;
      const skip = (reason: string) =>
        this.logger.debug(`Skipping asset ${line.id}@${ownerInstance} from ${peer}: ${reason}`);

      if (ownerInstance === parseFedimmichSettings().instanceName) {
        return skip("a local user's asset is never written");
      }
      if ([line.originalPath, ...line.files.map(({ path }) => path)].some((path) => !isAt(line, path))) {
        return skip("a path is not at the owner's instance");
      }

      const owner = await this.shadowUsers.find(trx, ownerInstance, line.ownerId);
      if (!owner) {
        return skip('owner not held');
      }

      const assetId = await this.remoteAssets.find(trx, ownerInstance, line.id);
      if (assetId && peer !== ownerInstance) {
        const holders = await this.remoteAssets.getHolders(trx, assetId);
        if (holders.length > 0 && !holders.includes(peer)) {
          return skip("neither the owner's instance nor the home of an album holding it");
        }
      }

      const checksum = Buffer.from(line.checksum, 'base64');
      if (await this.remoteAssets.hasChecksum(trx, owner.userId, checksum, assetId)) {
        return skip('the owner has another asset with this checksum');
      }

      const video = line.livePhotoVideoId && (await this.remoteAssets.find(trx, ownerInstance, line.livePhotoVideoId));
      await this.remoteAssets.upsert(trx, toInput(line, owner.userId, video || null));
    },
  };

  link: LineHandler<LinkLine> = {
    apply: async (trx, peer, line) => {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping link of ${line.assetId}@${line.assetInstance} to ${peer} album ${line.albumId}: ${reason}`,
        );

      const albumId = await this.remoteAlbums.find(trx, peer, line.albumId);
      if (!albumId) {
        return skip('album not held');
      }
      const assetId = await findHeldAsset(this.remoteAssets, trx, line.assetInstance, line.assetId);
      if (!assetId) {
        return skip('asset not held');
      }
      await this.remoteAssets.link(trx, albumId, assetId);
    },
  };
}
