import { Injectable } from '@nestjs/common';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';

/** Covers the clock difference between two instances and a call's wait on the origin. */
export const GRANT_RENEW_MARGIN_MS = 60_000;

type Held = { token: string; expiresAt: number };

const keyOf = (home: string | null, album: string, origin: string) => JSON.stringify([home, album, origin]);

/** Grants this instance holds, in memory, per album home, album and origin. */
@Injectable()
export class GrantHolder {
  now = () => Date.now();
  private held = new Map<string, Held>();
  private inflight = new Map<string, Promise<string>>();

  constructor(
    private peerClient: PeerClient,
    private grantService: GrantService,
  ) {}

  /** A grant from `home` for `album`, to use at `origin`: a held one, or a new one. A null `home` is this instance. */
  get(home: string | null, album: string, origin: string): Promise<string> {
    const key = keyOf(home, album, origin);
    const held = this.held.get(key);
    if (held && held.expiresAt - this.now() > GRANT_RENEW_MARGIN_MS) {
      return Promise.resolve(held.token);
    }

    let request = this.inflight.get(key);
    if (!request) {
      request = this.ask(home, album, origin, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, request);
    }
    return request;
  }

  forget(home: string | null, album: string, origin: string): void {
    this.held.delete(keyOf(home, album, origin));
  }

  private async ask(home: string | null, album: string, origin: string, key: string): Promise<string> {
    const { grant, expiresAt } =
      home === null
        ? await this.grantService.issueToSelf({ album, audience: origin })
        : await this.peerClient.forInstance(home).grant(album, origin);

    const now = this.now();
    for (const [heldKey, held] of this.held) {
      if (held.expiresAt <= now) {
        this.held.delete(heldKey);
      }
    }
    this.held.set(key, { token: grant, expiresAt: Date.parse(expiresAt) });
    return grant;
  }
}
