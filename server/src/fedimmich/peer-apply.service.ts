import { Injectable } from '@nestjs/common';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { PeerApplyRepository, Trx } from 'src/fedimmich/peer-apply.repository.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { InboundLine, ParsedLine, parseLine } from 'src/fedimmich/peer-sync-line.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export class PeerSyncResetError extends Error {}

export type SkipReason =
  'invalid_line' | 'unsupported' | 'rejected_by_database' | 'own_instance' | 'user_id_taken' | 'not_ours';

export type LineOutcome = { type: string; id?: string } & (
  { outcome: 'applied' | 'unchanged' } | { outcome: 'skipped'; reason: SkipReason }
);

type Skip = { reason: SkipReason; quiet: boolean };

type Result = 'applied' | 'unchanged' | Skip;

export type Batch = { trx: Trx; peer: string; thisInstance: string; trusted: string[] };

type Data<T extends InboundLine['type']> = Extract<InboundLine, { type: T }>['data'];

const skip = (reason: SkipReason, quiet = false): Skip => ({ reason, quiet });

const written = (changed: boolean): Result => (changed ? 'applied' : 'unchanged');

/** Postgres data exceptions (class 22) and integrity violations (class 23). */
const isDataError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^2[23][0-9A-Z]{3}$/.test(code);
};

@Injectable()
export class PeerApplyService {
  constructor(
    private repository: PeerApplyRepository,
    private shadowUsers: ShadowUserRepository,
    private cursors: PeerCursorRepository,
    private resolver: Resolver,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerApplyService.name);
  }

  /** Applies lines pulled from `peer` and saves their acks, all in one transaction. */
  async applyBatch(peer: string, lines: unknown[]): Promise<LineOutcome[]> {
    const { instanceName, trustedInstances } = parseFedimmichSettings();
    if (!instanceName) {
      throw new Error('This instance has no name');
    }
    if (!trustedInstances.includes(peer)) {
      throw new Error(`${peer} is not a trusted instance`);
    }

    const parsed = lines.map((line) => parseLine(line));
    if (parsed.some((line) => line.type === 'reset')) {
      throw new PeerSyncResetError(`${peer} sent a reset`);
    }
    if (parsed.length > 0 && parsed.at(-1)!.ack === undefined) {
      throw new Error(`A batch from ${peer} does not end on an acked line`);
    }

    return this.repository.batch(async (trx) => {
      const batch: Batch = { trx, peer, thisInstance: instanceName, trusted: trustedInstances };
      const outcomes: LineOutcome[] = [];
      for (const line of parsed) {
        outcomes.push(this.report(peer, line, await this.applyLine(batch, line)));
      }
      const acks = parsed.map(({ ack }) => ack).filter((ack) => ack !== undefined);
      await this.cursors.save(peer, acks, trx);
      return outcomes;
    });
  }

  /** Empties the avatars of shadow users whose instance left the trusted list, and drops their cached copies. */
  async clearAvatars(): Promise<void> {
    const { trustedInstances } = parseFedimmichSettings();
    for (const path of await this.shadowUsers.clearAvatars(trustedInstances)) {
      await this.resolver.evict(path);
    }
  }

  private applyLine(batch: Batch, { line }: ParsedLine): Promise<Result> {
    if (!line) {
      return Promise.resolve(skip('invalid_line'));
    }
    return this.repository.savepoint(
      batch.trx,
      () => this.dispatch(batch, line),
      (error) => (isDataError(error) ? skip('rejected_by_database') : undefined),
    );
  }

  private dispatch(batch: Batch, line: InboundLine): Promise<Result> {
    switch (line.type) {
      case 'user': {
        return this.applyUser(batch, line.data);
      }
      case 'userDelete': {
        return this.applyUserDelete(batch, line.data);
      }
      case 'ack':
      case 'complete': {
        return Promise.resolve('unchanged');
      }
      default: {
        return Promise.resolve(skip('unsupported'));
      }
    }
  }

  private async applyUser({ trx, peer, thisInstance, trusted }: Batch, data: Data<'user'>): Promise<Result> {
    const { id: userId, instance, name } = data;
    if (instance === thisInstance) {
      return skip('own_instance');
    }
    const user = await this.repository.getUser(userId, trx);

    if (instance === peer) {
      if (user && user.instance !== peer) {
        return skip('user_id_taken');
      }
      return written(await this.shadowUsers.upsert({ instance, userId, name, avatar: data.avatar }, trx));
    }

    // A co-member: a user of a third instance, sent by the instance that shares an album with them.
    if (user && user.instance !== instance) {
      return skip('user_id_taken');
    }
    if (user && trusted.includes(instance)) {
      return 'unchanged';
    }
    return written(await this.shadowUsers.upsert({ instance, userId, name, avatar: 'keep' }, trx));
  }

  private async applyUserDelete({ trx, peer }: Batch, { userId }: Data<'userDelete'>): Promise<Result> {
    // The peer's audit table also lists users of other instances.
    const deleted = await this.shadowUsers.delete(userId, peer, trx);
    return deleted ? 'applied' : skip('not_ours', true);
  }

  private report(peer: string, { type, id }: ParsedLine, result: Result): LineOutcome {
    if (typeof result === 'string') {
      return { type, id, outcome: result };
    }
    const message = `Skipped ${type} line ${id ?? '-'} from ${peer}: ${result.reason}`;
    if (result.quiet) {
      this.logger.debug(message);
    } else {
      this.logger.warn(message);
    }
    return { type, id, outcome: 'skipped', reason: result.reason };
  }
}
