import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { Peer, PeerClient, PeerError, PeerResponseError, WriteRefusedByPeerError } from 'src/fedimmich/peer-client.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** The message to show for a refusal by the home; nothing for any other failure. */
const refusalOf = (error: unknown): string | undefined => {
  if (error instanceof WriteRefusedByPeerError) {
    return "The album's instance refused the write";
  }
  // Immich's own refusals carry no federation code, and their message is meant for the user.
  if (error instanceof PeerResponseError && error.status && error.status >= 400 && error.status < 500) {
    return error.answer?.code === undefined ? error.answer?.message : undefined;
  }
};

/** An album on the instance that is its home. */
export type AlbumHome = { home: string; remoteId: string };

/** Sends a write to an album of another instance to that instance. */
@Injectable()
export class AlbumWriteRouter {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private remoteAlbums: RemoteAlbumRepository,
    private remoteAssets: RemoteAssetRepository,
    private client: PeerClient,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(AlbumWriteRouter.name);
  }

  /** Nothing for an album whose home is this instance. */
  homeOf(albumId: string): Promise<AlbumHome | undefined> {
    return this.remoteAlbums.getHome(this.db, albumId);
  }

  /** The asset as other instances know it: its instance, and its ID there. */
  async assetRef(localId: string): Promise<{ instance: string; remoteId: string }> {
    const ref = await this.remoteAssets.getRef(this.db, localId);
    // A copy of an album exists only on a named instance.
    return ref ?? { instance: parseFedimmichSettings().instanceName!, remoteId: localId };
  }

  /** Runs `call` against the home, and turns its failures into what the user sees. */
  async send({ home }: AlbumHome, call: (peer: Peer) => Promise<void>): Promise<void> {
    try {
      await call(this.client.forInstance(home));
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal !== undefined) {
        throw new BadRequestException(refusal);
      }
      if (error instanceof PeerError) {
        this.logger.warn(`A write to ${home} failed: ${error.message}`);
        throw new BadGatewayException("The album's instance could not be reached");
      }
      throw error;
    }
  }
}
