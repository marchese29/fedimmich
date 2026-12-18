import { Injectable } from '@nestjs/common';
import { thisInstanceName } from 'src/fedimmich/config.js';
import { NoGrantException } from 'src/fedimmich/federation-api.js';
import { signGrant } from 'src/fedimmich/grant.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';

@Injectable()
export class GrantService {
  constructor(
    private peerSyncRepository: PeerSyncRepository,
    private instanceKeyRepository: InstanceKeyRepository,
  ) {}

  /** Grants `peer` access to `album` at `audience`, if one of the peer's users is a member of it. */
  async issue(peer: string, { album, audience }: { album: string; audience: string }) {
    if (!(await this.peerSyncRepository.album.inScope(peer, album))) {
      throw new NoGrantException();
    }
    const { privateKey } = await this.instanceKeyRepository.getOrCreate();
    const issuer = thisInstanceName();
    const { token, expiresAt } = await signGrant({ issuer, audience, holder: peer, album }, privateKey);
    return { grant: token, expiresAt: expiresAt.toISOString() };
  }
}
