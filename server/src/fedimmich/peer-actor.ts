import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

export type Refuse = (reason: string) => never;

/** The checks every request a peer makes to an album of this instance starts with. */
@Injectable()
export class PeerActor {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private shadowUserRepository: ShadowUserRepository,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerActor.name);
  }

  /** Every refusal is the same `WriteRefusedException`; the reason is only logged. */
  refusal(peer: string, albumId: string): Refuse {
    return (reason) => {
      this.logger.warn(`Refused ${peer} a request on album ${albumId}: ${reason}`);
      throw new WriteRefusedException();
    };
  }

  /** The peer's user a request acts as, on an album of this instance. */
  async authorize(peer: string, albumId: string, userId: string): Promise<AuthDto> {
    const refuse = this.refusal(peer, albumId);
    const auth = await this.actingUser(peer, userId, refuse);
    await this.checkHome(albumId, refuse);
    return auth;
  }

  private async actingUser(peer: string, userId: string, refuse: Refuse): Promise<AuthDto> {
    const found = await this.shadowUserRepository.findAuthUser(this.db, peer, userId);
    if (!found) {
      return refuse(`no user ${userId} of that instance`);
    }
    return found.deletedAt ? refuse(`user ${userId} is deleted`) : { user: found.user };
  }

  private async checkHome(albumId: string, refuse: Refuse): Promise<void> {
    if (!z.uuid().safeParse(albumId).success || !(await this.remoteAlbumRepository.isLocal(this.db, albumId))) {
      refuse('not an album of this instance');
    }
  }
}
