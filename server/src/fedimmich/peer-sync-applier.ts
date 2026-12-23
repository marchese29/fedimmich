import { Kysely } from 'kysely';
import z from 'zod';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import type { PeerEffect, PeerEffectRunnerLike, ResponseEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { LINE_DATA_SCHEMAS, LineEnvelopeSchema, LineType, isLineType } from 'src/fedimmich/peer-sync-line.schema.js';
import { CursorType, PeerAck, PeerSyncLine } from 'src/fedimmich/peer-sync-payload.js';
import { DB } from 'src/schema/index.js';

export const BATCH_SIZE = 1000;
export const MAX_UNACKED = 1000;

const CONTROL_TYPES = new Set<string>(['ack', 'reset', 'complete']);

type DataLine = Exclude<PeerSyncLine, { type: 'ack' | 'reset' | 'complete' }>;

/** Applies a run of consecutive lines of one type, in order. */
export type LineHandler<T> = { apply(trx: Kysely<DB>, peer: string, lines: T[]): Promise<PeerEffect[]> };

/** A handler that applies one line at a time. */
export const eachLine =
  <T>(
    apply: (trx: Kysely<DB>, peer: string, line: T) => Promise<PeerEffect | PeerEffect[] | void>,
  ): LineHandler<T>['apply'] =>
  async (trx, peer, lines) => {
    const effects: PeerEffect[] = [];
    for (const line of lines) {
      const effect = await apply(trx, peer, line);
      if (effect) {
        effects.push(...[effect].flat());
      }
    }
    return effects;
  };

export type LineHandlers = { [L in DataLine as L['type']]?: LineHandler<L['data']> };

export class InvalidLineError extends Error {}

export class UnackedLinesError extends Error {}

type Line = { type: LineType; data: unknown; ack?: PeerAck };

const describeIssues = ({ issues }: z.ZodError) =>
  issues.map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message)).join('; ');

/** Applies a pulled stream. Any error fails the pull; batches already applied stay. */
export class PeerSyncApplier {
  constructor(
    private db: Kysely<DB>,
    private peerCursorRepository: PeerCursorRepository,
    private lineHandlers: LineHandlers,
    private peerEffectRunner: PeerEffectRunnerLike,
  ) {}

  /** True when the stream reached `complete` or `reset`. */
  async apply(peer: string, lines: AsyncIterable<unknown>): Promise<boolean> {
    const runner = this.peerEffectRunner.forResponse();
    try {
      return await this.applyLines(peer, lines, runner);
    } finally {
      await runner.finish();
    }
  }

  private async applyLines(peer: string, lines: AsyncIterable<unknown>, runner: ResponseEffectRunner) {
    let batch: Line[] = [];
    let unacked = 0;
    let lastAcked = -1;

    for await (const raw of lines) {
      const line = this.parse(peer, raw);

      if (line.type === 'reset') {
        await this.applyBatch(peer, batch.slice(0, lastAcked + 1), true, runner);
        return true;
      }

      batch.push(line);
      if (!line.ack) {
        if (++unacked >= MAX_UNACKED) {
          throw new UnackedLinesError(`${peer} sent ${MAX_UNACKED} lines without an ack`);
        }
        continue;
      }

      unacked = 0;
      lastAcked = batch.length - 1;
      if (line.type === 'complete') {
        await this.applyBatch(peer, batch, false, runner);
        return true;
      }
      if (batch.length < BATCH_SIZE) {
        continue;
      }
      await this.applyBatch(peer, batch, false, runner);
      batch = [];
      lastAcked = -1;
    }

    await this.applyBatch(peer, batch.slice(0, lastAcked + 1), false, runner);
    return false;
  }

  private parse(peer: string, raw: unknown): Line {
    const envelope = LineEnvelopeSchema.safeParse(raw);
    if (!envelope.success) {
      throw new InvalidLineError(`Invalid line from ${peer}: ${describeIssues(envelope.error)}`);
    }
    const { type, data, ack } = envelope.data;
    if (!isLineType(type)) {
      throw new InvalidLineError(`Unknown line type ${type} from ${peer}`);
    }
    const result = LINE_DATA_SCHEMAS[type].safeParse(data);
    if (!result.success) {
      throw new InvalidLineError(`Invalid ${type} line from ${peer}: ${describeIssues(result.error)}`);
    }
    return { type, data: result.data, ack };
  }

  private async applyBatch(peer: string, lines: Line[], reset: boolean, runner: ResponseEffectRunner) {
    if (lines.length === 0 && !reset) {
      return;
    }
    const effects: PeerEffect[] = [];
    await this.db.transaction().execute(async (trx) => {
      const acks = new Map<CursorType, PeerAck>();
      let run: { type: LineType; data: unknown[] } | undefined;
      const flush = async () => {
        if (!run) {
          return;
        }
        effects.push(...(await this.handlerFor(run.type).apply(trx, peer, run.data)));
        run = undefined;
      };
      for (const { type, data, ack } of lines) {
        if (!CONTROL_TYPES.has(type)) {
          if (run?.type !== type) {
            await flush();
            run = { type, data: [] };
          }
          run.data.push(data);
        }
        if (ack) {
          acks.set(ack.type, ack);
        }
      }
      await flush();
      await (reset
        ? this.peerCursorRepository.clear(trx, peer)
        : this.peerCursorRepository.save(trx, peer, acks.values().toArray()));
    });
    await runner.run(effects);
  }

  private handlerFor(type: LineType) {
    const handler = this.lineHandlers[type as DataLine['type']] as LineHandler<unknown> | undefined;
    if (!handler) {
      throw new Error(`No handler for ${type} lines`);
    }
    return handler;
  }
}
