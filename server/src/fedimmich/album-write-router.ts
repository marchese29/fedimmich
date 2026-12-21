import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { Peer, PeerClient, PeerError, PeerResponseError, WriteRefusedByPeerError } from 'src/fedimmich/peer-client.js';
import { RemoteRef } from 'src/fedimmich/peer-sync-base.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

const WRITE_REFUSED = "The album's instance refused the write";
const READ_REFUSED = "The album's instance refused the request";

/** The message to show for a refusal by the home, with `refused` for one that has no message of its own; nothing for any other failure. */
const refusalOf = (error: unknown, refused: string): string | undefined => {
  if (error instanceof WriteRefusedByPeerError) {
    return refused;
  }
  // Immich's own refusals carry no federation code, and their message is meant for the user.
  if (error instanceof PeerResponseError && error.status && error.status >= 400 && error.status < 500) {
    return error.answer?.code === undefined ? error.answer?.message : undefined;
  }
};

/** Sends a write to an album of another instance to that instance. */
@Injectable()
export class AlbumWriteRouter {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private peerClient: PeerClient,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(AlbumWriteRouter.name);
  }

  /** Nothing for an album whose home is this instance. */
  homeOf(albumId: string): Promise<RemoteRef | undefined> {
    return this.remoteAlbumRepository.getHome(this.db, albumId);
  }

  /** Runs `call` against the home, and turns its failures into what the user sees. */
  send<T>(home: RemoteRef, call: (peer: Peer) => Promise<T>): Promise<T> {
    return this.exchange(home, call, WRITE_REFUSED);
  }

  private async exchange<T>(
    { instance: home }: RemoteRef,
    call: (peer: Peer) => Promise<T>,
    refused: string,
  ): Promise<T> {
    try {
      return await call(this.peerClient.forInstance(home));
    } catch (error) {
      const refusal = refusalOf(error, refused);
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

  /** As `send`, but a home that cannot be reached answers `whenUnreachable`. A refusal still reaches the user. */
  async read<T>(home: RemoteRef, call: (peer: Peer) => Promise<T>, whenUnreachable: T): Promise<T> {
    try {
      return await this.exchange(home, call, READ_REFUSED);
    } catch (error) {
      if (error instanceof BadGatewayException) {
        return whenUnreachable;
      }
      throw error;
    }
  }
}
