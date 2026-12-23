import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AssetEditParameters } from 'src/dtos/editing.dto.js';
import { AssetStatus } from 'src/enum.js';
import { isThisInstance } from 'src/fedimmich/config.js';
import type { PeerEffect } from 'src/fedimmich/peer-effect-runner.js';
import { LineHandler, eachLine } from 'src/fedimmich/peer-sync-applier.js';
import { AssetDeleteLine, AssetLine, LinkLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetInput, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { parseRemoteUri } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** The first of the line's paths that is not this asset's at its owner's instance, named for a log line. */
const misplacedPath = (line: AssetLine): string | undefined => {
  const isAt = (path: string) => {
    const uri = parseRemoteUri(path);
    return uri.kind === 'asset' && uri.peer === line.ownerInstance && uri.assetId === line.id;
  };
  if (!isAt(line.originalPath)) {
    return 'original';
  }
  const file = line.files.find(({ path }) => !isAt(path));
  return file && `${file.isEdited ? 'edited ' : ''}${file.type} file`;
};

const toInput = (line: AssetLine, ownerLocalId: string, videoLocalId: string | null): RemoteAssetInput => {
  const date = (value: string | null) => (value === null ? null : new Date(value));
  const deletedAt = date(line.deletedAt);
  return {
    instance: line.ownerInstance,
    remoteId: line.id,
    row: {
      ownerId: ownerLocalId,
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
      livePhotoVideoId: videoLocalId,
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

/** `asset`, `assetDelete`, `link` and `linkDelete` lines, under the design's authority rule. A line that fails it is skipped. */
@Injectable()
export class PeerAssetHandlers {
  constructor(
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private shadowUserRepository: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAssetHandlers.name);
  }

  asset: LineHandler<AssetLine> = {
    apply: eachLine(async (trx, peer, line) => {
      const { ownerInstance } = line;
      const skip = (reason: string) =>
        this.logger.debug(`Skipping asset ${line.id}@${ownerInstance} from ${peer}: ${reason}`);

      // This instance's own assets are only ever written here, never by a peer.
      if (isThisInstance(ownerInstance)) {
        return skip("a local user's asset is never written");
      }

      // Files are fetched from the owner's instance, so every path must point there.
      const misplaced = misplacedPath(line);
      if (misplaced) {
        return skip(`the ${misplaced} is not this asset's at its owner's instance`);
      }

      // An asset needs its owner, as a shadow user.
      const owner = await this.shadowUserRepository.find(trx, ownerInstance, line.ownerId);
      if (!owner) {
        return skip('owner not known');
      }

      // A change to a known asset comes from its owner's instance, or the home of an album containing it.
      const asset = await this.remoteAssetRepository.find(trx, ownerInstance, line.id);
      if (asset && peer !== ownerInstance) {
        const homes = await this.remoteAssetRepository.getAlbumHomes(trx, asset.assetId);
        if (homes.length > 0 && !homes.includes(peer)) {
          return skip("neither the owner's instance nor the home of an album containing it");
        }
      }

      // Postgres allows one asset per checksum and owner outside a library.
      const checksum = Buffer.from(line.checksum, 'base64');
      if (await this.remoteAssetRepository.hasChecksum(trx, owner.userId, checksum, asset?.assetId)) {
        return skip('the owner has another asset with this checksum');
      }

      // The video half is sent just before its still; if it was skipped, the still has none.
      const video =
        line.livePhotoVideoId && (await this.remoteAssetRepository.find(trx, ownerInstance, line.livePhotoVideoId));
      const input = toInput(line, owner.userId, video ? video.assetId : null);
      if (!asset) {
        await this.remoteAssetRepository.create(trx, input);
        return;
      }
      const { stalePaths } = await this.remoteAssetRepository.update(trx, asset, input);
      if (stalePaths.length > 0) {
        return { type: 'evict', paths: stalePaths };
      }
    }),
  };

  /** Looked up by the peer, so it can only delete assets of its own users. */
  assetDelete: LineHandler<AssetDeleteLine> = {
    apply: async (trx, peer, lines) => {
      const { localIds, freeVideoIds } = await this.remoteAssetRepository.getAssetsToDelete(
        trx,
        peer,
        lines.map(({ assetId }) => assetId),
      );
      for (const { assetId } of lines) {
        if (!localIds.has(assetId)) {
          this.logger.debug(`Skipping delete of asset ${assetId} from ${peer}: asset not known`);
        }
      }
      const paths = await this.remoteAssetRepository.deleteAll(trx, [
        ...new Set([...localIds.values(), ...freeVideoIds]),
      ]);
      return paths.length > 0 ? [{ type: 'evict', paths }] : [];
    },
  };

  link: LineHandler<LinkLine> = {
    apply: async (trx, peer, lines) => {
      const effects: PeerEffect[] = [];
      const links = await this.resolveLinks(trx, peer, lines, 'link of', 'to');
      for (const [albumId, localIds] of links) {
        effects.push({ type: 'albumChanged', albumId, listChanged: false, userIds: [] });
        if (await this.remoteAssetRepository.link(trx, albumId, localIds)) {
          effects.push({ type: 'assets', albumId });
        }
      }
      return effects;
    },
  };

  /** The asset row stays, even in no album. */
  linkDelete: LineHandler<LinkLine> = {
    apply: async (trx, peer, lines) => {
      const effects: PeerEffect[] = [];
      const links = await this.resolveLinks(trx, peer, lines, 'unlink of', 'from');
      for (const [albumId, localIds] of links) {
        await this.remoteAssetRepository.unlink(trx, albumId, localIds);
        effects.push({ type: 'albumChanged', albumId, listChanged: false, userIds: [] });
      }
      return effects;
    },
  };

  /**
  The local assets of a run of link lines, by local album. Albums are found by the peer as home, so a
  peer cannot link into another home's album.
  */
  private async resolveLinks(
    trx: Kysely<DB>,
    peer: string,
    lines: LinkLine[],
    action: string,
    preposition: string,
  ): Promise<Map<string, string[]>> {
    const albums = await this.remoteAlbumRepository.localIdsOf(trx, peer, [
      ...new Set(lines.map(({ albumId }) => albumId)),
    ]);
    const localIds = await this.remoteAssetRepository.localIdsOf(
      trx,
      lines.filter(({ albumId }) => albums.has(albumId)),
    );

    const links = new Map<string, string[]>();
    for (const line of lines) {
      const skip = (reason: string) =>
        this.logger.debug(
          `Skipping ${action} ${line.assetId}@${line.assetInstance} ${preposition} ${peer} album ${line.albumId}: ${reason}`,
        );
      const albumId = albums.get(line.albumId);
      if (!albumId) {
        skip('album not known');
        continue;
      }
      const localId = localIds.get(line);
      if (!localId) {
        skip('asset not known');
        continue;
      }
      const ids = links.get(albumId);
      if (ids) {
        ids.push(localId);
      } else {
        links.set(albumId, [localId]);
      }
    }
    return links;
  }
}
