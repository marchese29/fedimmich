import { Injectable } from '@nestjs/common';
import z from 'zod';
import { PeerClient, PeerResponseError } from 'src/fedimmich/peer-client.js';

/** Covers the clock difference between two instances and a call's wait on the origin. */
export const GRANT_RENEW_MARGIN_MS = 60_000;

const GrantAnswerSchema = z.object({ grant: z.string().min(1), expiresAt: z.iso.datetime() });

type Held = { token: string; expiresAt: number };

const keyOf = (home: string, album: string, origin: string) => JSON.stringify([home, album, origin]);

/** Grants this instance holds, in memory, per album home, album and origin. */
@Injectable()
export class GrantHolder {
  now = () => Date.now();
  private held = new Map<string, Held>();
  private inflight = new Map<string, Promise<string>>();

  constructor(private client: PeerClient) {}

  /** A grant from `home` for `album`, to use at `origin`: a held one, or a new one. */
  get(home: string, album: string, origin: string): Promise<string> {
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

  forget(home: string, album: string, origin: string): void {
    this.held.delete(keyOf(home, album, origin));
  }

  private async ask(home: string, album: string, origin: string, key: string): Promise<string> {
    const answer = await this.client.call<unknown>(home, {
      method: 'POST',
      path: '/grants',
      body: { album, audience: origin },
    });
    const parsed = GrantAnswerSchema.safeParse(answer);
    if (!parsed.success) {
      throw new PeerResponseError(`${home} answered with a malformed grant`);
    }

    const now = this.now();
    for (const [heldKey, { expiresAt }] of this.held) {
      if (expiresAt <= now) {
        this.held.delete(heldKey);
      }
    }
    this.held.set(key, { token: parsed.data.grant, expiresAt: Date.parse(parsed.data.expiresAt) });
    return parsed.data.grant;
  }
}
