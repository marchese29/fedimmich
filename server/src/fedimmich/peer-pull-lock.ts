import { asPostgresConfig } from '@immich/sql-tools';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import postgres from 'postgres';
import { ConfigRepository } from 'src/repositories/config.repository.js';

/** First key of a two-key advisory lock, so it cannot meet Immich's one-key `DatabaseLock` values. */
export const PEER_PULL_LOCK = 73_431_003;

/** Lets one process at a time pull from a peer. Its locks end with its connection, which `onLost` reports. */
@Injectable()
export class PeerPullLock implements OnModuleDestroy {
  private sql?: postgres.Sql;
  private ending = false;
  private lost = new Set<() => void>();

  constructor(private configRepository: ConfigRepository) {}

  async tryAcquire(peer: string): Promise<boolean> {
    const [row] = await this.connection()`SELECT pg_try_advisory_lock(${PEER_PULL_LOCK}, hashtext(${peer})) AS locked`;
    return row.locked as boolean;
  }

  /** Waits for the lock. Rejects when `signal` aborts. */
  async acquire(peer: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const query = this.connection()`SELECT pg_advisory_lock(${PEER_PULL_LOCK}, hashtext(${peer}))`.execute();
    const cancel = () => void query.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await query;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async release(peer: string): Promise<void> {
    await this.connection()`SELECT pg_advisory_unlock(${PEER_PULL_LOCK}, hashtext(${peer}))`;
  }

  /** Runs `callback` whenever the connection drops. Returns a function that stops it. */
  onLost(callback: () => void): () => void {
    this.lost.add(callback);
    return () => void this.lost.delete(callback);
  }

  async onModuleDestroy() {
    this.ending = true;
    await this.sql?.end();
  }

  private connection(): postgres.Sql {
    const { ssl, ...config } = asPostgresConfig(this.configRepository.getEnv().database.config);
    this.sql ??= postgres({
      ...config,
      ssl: ssl as postgres.Options['ssl'],
      max: 1,
      // A recycled connection would silently drop the locks.
      max_lifetime: null,
      onclose: () => {
        if (!this.ending) {
          for (const callback of this.lost) {
            callback();
          }
        }
      },
    });
    return this.sql;
  }
}
