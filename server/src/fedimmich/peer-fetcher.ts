import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { Readable, Transform, pipeline } from 'node:stream';
import { ChecksumAlgorithm } from 'src/enum.js';
import { RemoteFetcher, RemoteFile } from 'src/fedimmich/fetch.js';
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
  Object.assign(new Error(`${uri} is missing: ${reason}`, options), { code: 'ENOENT' });

/** Fetches a remote asset's files from its origin, under a grant from an album that holds the asset. */
@Injectable()
export class PeerFetcher implements RemoteFetcher {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private remoteAssets: RemoteAssetRepository,
    private grants: GrantHolder,
    private client: PeerClient,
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

    const asset = await this.remoteAssets.findForFetch(this.db, peer, assetId);
    if (!asset) {
      throw missing(uri, 'no such asset');
    }
    const albums = await this.remoteAssets.getRemoteAlbums(this.db, asset.localId);
    if (albums.length === 0) {
      throw missing(uri, 'in no remote album');
    }

    let refusal: unknown;
    for (const { home, remoteId } of albums) {
      let grant: string;
      try {
        grant = await this.grants.get(home, remoteId, peer);
      } catch (error) {
        if (error instanceof NoGrantByPeerError) {
          refusal = error;
          continue;
        }
        throw error;
      }

      let fetched: RemoteFile;
      try {
        fetched = await this.client.bytes(peer, { method: 'GET', path: `/assets/${assetId}/${file}`, grant });
      } catch (error) {
        if (error instanceof NoFileByPeerError) {
          throw missing(uri, 'the origin has no such file', { cause: error });
        }
        if (error instanceof BadGrantByPeerError) {
          this.grants.forget(home, remoteId, peer);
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
      return await this.client.bytes(peer, { method: 'GET', path: `/users/${userId}/avatar` });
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
