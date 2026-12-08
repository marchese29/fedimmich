import { Injectable } from '@nestjs/common';
import { CacheControl } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import type { GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { PeerAssetFileRepository } from 'src/fedimmich/peer-asset-file.repository.js';
import { originalFileName, parseRemoteFileName } from 'src/fedimmich/peer-sync-payload.js';
import { isRemote } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds the file a grant holder asks for. Every refusal is the same `NoFileException`. */
@Injectable()
export class PeerAssetFileService {
  constructor(
    private repository: PeerAssetFileRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAssetFileService.name);
  }

  async find(grant: GrantedAccess, assetId: string, file: string): Promise<ImmichFileResponse> {
    const refuse = (reason: string): never => {
      this.logger.warn(`Refused ${grant.holder} the file ${assetId}/${file}: ${reason}`);
      throw new NoFileException();
    };

    if (!UUID_RE.test(assetId) || !UUID_RE.test(grant.album)) {
      return refuse('not an ID');
    }
    const thisInstance = parseFedimmichSettings().instanceName!;
    const albumId = await this.repository.findAlbum(grant.issuer, grant.album, thisInstance);
    if (!albumId) {
      return refuse(`no album ${grant.album} from ${grant.issuer}`);
    }
    const asset = await this.repository.findAsset(albumId, assetId);
    if (!asset) {
      return refuse(`not in album ${albumId}`);
    }
    const path = await this.findPath(assetId, asset.originalPath, file);
    if (path === undefined) {
      return refuse('no such file');
    }
    if (isRemote(path)) {
      return refuse('the file is not on this instance');
    }
    return new ImmichFileResponse({ path, contentType: mimeTypes.lookup(path), cacheControl: CacheControl.None });
  }

  private findPath(assetId: string, originalPath: string, file: string): Promise<string | undefined> {
    if (originalFileName(originalPath) === file) {
      return Promise.resolve(originalPath);
    }
    const wanted = parseRemoteFileName(file);
    return wanted ? this.repository.findFilePath(assetId, wanted.type, wanted.isEdited) : Promise.resolve(undefined);
  }
}
