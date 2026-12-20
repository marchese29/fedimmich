import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { Readable, Transform, pipeline } from 'node:stream';
import { ChecksumAlgorithm } from 'src/enum.js';
import { RemoteFetcher, RemoteFile, missingFile } from 'src/fedimmich/fetch.js';
import { GrantHolder } from 'src/fedimmich/grant-holder.js';
import {
  BadGrantByPeerError,
  InstanceNotTrustedError,
  NoFileByPeerError,
  NoGrantByPeerError,
  PeerClient,
} from 'src/fedimmich/peer-client.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { parseRemoteUri } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

const missing = (uri: string, reason: string, options?: ErrorOptions) =>
  missingFile(`${uri} is missing: ${reason}`, options);

/**
Fetches a remote asset's files from its origin, under a grant from an album that holds the asset.
An album this instance is home to is signed for here, with no call.
*/
@Injectable()
export class PeerFetcher implements RemoteFetcher {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private remoteAssetRepository: RemoteAssetRepository,
    private grantHolder: GrantHolder,
    private peerClient: PeerClient,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerFetcher.name);
  }

  async fetch(uri: string): Promise<RemoteFile> {
    const parts = parseRemoteUri(uri);
    if (parts.kind === 'avatar') {
      return this.fetchAvatar(uri, parts.peer, parts.userId);
    }
    const { peer, assetId, file } = parts;

    const asset = await this.remoteAssetRepository.findForFetch(this.db, peer, assetId);
    if (!asset) {
      throw missing(uri, 'no such asset');
    }
    const albums = await this.remoteAssetRepository.getAlbumsForFetch(this.db, asset.localId);
    if (albums.length === 0) {
      throw missing(uri, 'in no album');
    }

    let refusal: unknown;
    for (const { home, idAtHome } of albums) {
      let grant: string;
      try {
        grant = await this.grantHolder.get(home, idAtHome, peer);
      } catch (error) {
        if (error instanceof NoGrantByPeerError) {
          refusal = error;
          continue;
        }
        throw error;
      }

      let fetched: RemoteFile;
      try {
        fetched = await this.peerClient.forInstance(peer).assetFile(assetId, file, grant);
      } catch (error) {
        if (error instanceof NoFileByPeerError) {
          throw missing(uri, 'the origin has no such file', { cause: error });
        }
        if (error instanceof BadGrantByPeerError) {
          this.grantHolder.forget(home, idAtHome, peer);
        }
        throw error;
      }

      if (uri === asset.originalPath && asset.checksumAlgorithm === ChecksumAlgorithm.sha1File) {
        return { stream: this.checked(fetched.stream, asset.checksum, uri), length: fetched.length };
      }
      return fetched;
    }
    throw refusal;
  }

  /** An avatar needs no grant, only a listed peer. */
  private async fetchAvatar(uri: string, peer: string, userId: string): Promise<RemoteFile> {
    try {
      return await this.peerClient.forInstance(peer).avatar(userId);
    } catch (error) {
      if (error instanceof NoFileByPeerError || error instanceof InstanceNotTrustedError) {
        throw missing(uri, 'the origin has no such avatar', { cause: error });
      }
      throw error;
    }
  }

  /** Fails the stream at its end when the bytes do not match the checksum. */
  private checked(source: Readable, checksum: Buffer, uri: string): Readable {
    const hash = createHash('sha1');
    const check = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
      flush: (callback) => {
        if (hash.digest().equals(checksum)) {
          callback();
          return;
        }
        this.logger.warn(`The origin sent ${uri} with a checksum that does not match`);
        callback(new Error(`${uri} does not match its checksum`));
      },
    });
    return pipeline(source, check, () => {});
  }
}
