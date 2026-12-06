import { createPostgres } from '@immich/sql-tools';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ClientDisconnectedError } from 'src/utils/response.js';

const CHANNEL = 'fedimmich_peer_sync';

/** Wakes held sync responses when a table the stream reads changes. */
@Injectable()
export class PeerSyncWaker implements OnModuleDestroy {
  holdMs = 25_000;
  /** Lets the rest of a burst of writes land before the stream runs again. */
  settleMs = 500;

  private count = 0;
  private waiters = new Set<() => void>();
  private sql?: ReturnType<typeof createPostgres>;
  private listening?: Promise<boolean>;

  constructor(
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerSyncWaker.name);
  }

  async mark(): Promise<number> {
    this.listening ??= this.listen();
    if (!(await this.listening)) {
      this.listening = undefined;
    }
    return this.count;
  }

  /** Resolves `true` after a notification later than `mark`, `false` at the deadline. */
  async waitForChange(mark: number, deadline: number, response: Writable): Promise<boolean> {
    const woken = await new Promise<boolean>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(onBump);
        response.off('close', onClose);
      };
      const onBump = () => {
        if (this.count <= mark) {
          return;
        }
        done();
        resolve(true);
      };
      const onClose = () => {
        done();
        reject(new ClientDisconnectedError());
      };
      const timer = setTimeout(
        () => {
          done();
          resolve(false);
        },
        Math.max(0, deadline - Date.now()),
      );
      this.waiters.add(onBump);
      response.once('close', onClose);
      if (response.destroyed) {
        onClose();
      } else {
        onBump();
      }
    });

    if (woken) {
      await sleep(this.settleMs);
    }
    return woken;
  }

  async onModuleDestroy() {
    await this.sql?.end();
  }

  private bump = () => {
    this.count++;
    for (const waiter of this.waiters) {
      waiter();
    }
  };

  private async listen() {
    try {
      this.sql ??= createPostgres({ maxConnections: 1, connection: this.configRepository.getEnv().database.config });
      // postgres.js reconnects by itself and calls the last argument again, so a reconnect wakes everyone once.
      await this.sql.listen(CHANNEL, this.bump, this.bump);
      return true;
    } catch (error) {
      this.logger.error(`Could not listen for ${CHANNEL}`, error);
      return false;
    }
  }
}
