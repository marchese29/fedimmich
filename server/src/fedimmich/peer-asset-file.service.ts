import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { CacheControl } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { isThisInstance } from 'src/fedimmich/config.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import type { GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { originalFileName, parseRemoteFileName } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { isRemote } from 'src/fedimmich/uri.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds the file a grant holder asks for. Every refusal is the same `NoFileException`. */
@Injectable()
export class PeerAssetFileService {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private albumAssetRepository: AlbumAssetRepository,
    private assetFileRepository: AssetFileRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAssetFileService.name);
  }

  async getFileForGrant(grant: GrantedAccess, assetId: string, file: string): Promise<ImmichFileResponse> {
    const refuse = (reason: string): never => {
      this.logger.warn(`Refused ${grant.holder} the file ${assetId}/${file}: ${reason}`);
      throw new NoFileException();
    };

    if (!UUID_RE.test(assetId) || !UUID_RE.test(grant.album)) {
      return refuse('not an ID');
    }
    const albumId = await this.getGrantedAlbumId(grant);
    if (!albumId) {
      return refuse(`no album ${grant.album} from ${grant.issuer}`);
    }
    const originalPath = await this.albumAssetRepository.getSharedOriginalPath(albumId, assetId);
    if (!originalPath) {
      return refuse(`not in album ${albumId}`);
    }
    const path = await this.getFilePath(assetId, originalPath, file);
    if (path === undefined) {
      return refuse('no such file');
    }
    if (isRemote(path)) {
      return refuse('the file is not on this instance');
    }
    return new ImmichFileResponse({ path, contentType: mimeTypes.lookup(path), cacheControl: CacheControl.None });
  }

  /** The local ID of the granted album. An issuer only reaches albums whose home it is. */
  private async getGrantedAlbumId({ issuer, album }: GrantedAccess): Promise<string | undefined> {
    if (!isThisInstance(issuer)) {
      const found = await this.remoteAlbumRepository.find(this.db, issuer, album);
      return found?.id;
    }
    return (await this.remoteAlbumRepository.isLocal(this.db, album)) ? album : undefined;
  }

  private async getFilePath(assetId: string, originalPath: string, file: string): Promise<string | undefined> {
    if (originalFileName(originalPath) === file) {
      return originalPath;
    }
    const wanted = parseRemoteFileName(file);
    if (!wanted) {
      return undefined;
    }
    const [found] = await this.assetFileRepository.search({ assetId, type: wanted.type, isEdited: wanted.isEdited });
    return found?.path;
  }
}
