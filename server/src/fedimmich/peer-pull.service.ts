import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { ImmichWorker } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { DepartedInstanceSweep } from 'src/fedimmich/departed-instances.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerPullLock } from 'src/fedimmich/peer-pull-lock.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

/** Keeps a pull open to every trusted instance, from the microservices worker. */
@Injectable()
export class PeerPullService implements OnApplicationBootstrap, OnModuleDestroy {
  /** The least time between the starts of two pulls from one peer. */
  minGapMs = 1000;
  /** Backoff after a failed pull: `backoffBaseMs`, doubling to `backoffMaxMs`, each ±20 %. */
  backoffBaseMs = 1000;
  backoffMaxMs = 60_000;
  /** How long to wait when another process pulls from the peer. */
  lockedWaitMs = 60_000;

  private stopping = new AbortController();
  private loops: Promise<void>[] = [];
  private starting: Promise<void> = Promise.resolve();

  constructor(
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
    private peerClient: PeerClient,
    private peerCursorRepository: PeerCursorRepository,
    private peerSyncApplier: PeerSyncApplier,
    private peerPullLock: PeerPullLock,
    private departedInstanceSweep: DepartedInstanceSweep,
  ) {
    this.logger.setContext(PeerPullService.name);
  }

  onApplicationBootstrap() {
    if (this.configRepository.getWorker() !== ImmichWorker.Microservices) {
      return;
    }
    const { instanceName, trustedInstances } = parseFedimmichSettings();
    if (!instanceName) {
      return;
    }
    this.starting = this.start(trustedInstances);
  }

  async onModuleDestroy() {
    this.stopping.abort();
    await this.starting;
    await Promise.allSettled(this.loops);
  }

  /** Sweeps what departed instances left behind, holding every pull lock so no other process pulls meanwhile. */
  private async start(trusted: string[]) {
    const { signal } = this.stopping;
    const held: string[] = [];
    try {
      for (const peer of [...trusted].sort()) {
        await this.peerPullLock.acquire(peer, signal);
        held.push(peer);
      }
      await this.departedInstanceSweep.run(trusted);
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      this.logger.warn(`Sweeping departed instances failed: ${messageOf(error)}`);
    } finally {
      for (const peer of held) {
        await this.peerPullLock.release(peer).catch((error: unknown) => {
          this.logger.debug(`Could not release the pull lock for ${peer}: ${messageOf(error)}`);
        });
      }
    }
    if (!signal.aborted) {
      this.loops = trusted.map((peer) => this.loop(peer));
    }
  }

  /** Pulls until the peer's stream completes. False when another process holds the peer. */
  async pullOnce(peer: string, signal: AbortSignal): Promise<boolean> {
    if (!(await this.peerPullLock.tryAcquire(peer))) {
      return false;
    }

    // Losing the lock ends this pull only, so the loop can take the lock again.
    const lost = new AbortController();
    const forgetLost = this.peerPullLock.onLost(() => lost.abort());

    try {
      const cursors = await this.peerCursorRepository.get(peer);
      const lines = this.peerClient.forInstance(peer).sync(cursors, AbortSignal.any([signal, lost.signal]));
      if (!(await this.peerSyncApplier.apply(peer, lines))) {
        throw new Error(`${peer} ended its stream before it was complete`);
      }
      return true;
    } finally {
      forgetLost();
      await this.peerPullLock.release(peer).catch((error: unknown) => {
        this.logger.debug(`Could not release the pull lock for ${peer}: ${messageOf(error)}`);
      });
    }
  }

  private async loop(peer: string) {
    const { signal } = this.stopping;
    let failures = 0;
    let lastFailure: string | undefined;

    while (!signal.aborted) {
      const started = Date.now();
      let delayMs: number;
      try {
        if (await this.pullOnce(peer, signal)) {
          if (lastFailure !== undefined) {
            this.logger.log(`Pulling from ${peer} works again`);
          }
          failures = 0;
          lastFailure = undefined;
          delayMs = this.minGapMs - (Date.now() - started);
        } else {
          delayMs = this.lockedWaitMs;
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        failures++;
        const message = messageOf(error);
        if (message === lastFailure) {
          this.logger.debug(`Pulling from ${peer} failed again: ${message}`);
        } else {
          this.logger.warn(`Pulling from ${peer} failed: ${message}`);
        }
        lastFailure = message;
        delayMs = this.backoff(failures);
      }

      await sleep(Math.max(0, delayMs), undefined, { signal }).catch(() => {});
    }
  }

  private backoff(failures: number) {
    const base = Math.min(this.backoffBaseMs * 2 ** (failures - 1), this.backoffMaxMs);
    return base * (0.8 + Math.random() * 0.4);
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
