import { Kysely, sql } from 'kysely';
import type { PostgresError } from 'postgres';
import z from 'zod';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { LINE_DATA_SCHEMAS, LineEnvelopeSchema, isLineType } from 'src/fedimmich/peer-sync-line.schema.js';
import { CursorType, PeerAck, PeerSyncLine } from 'src/fedimmich/peer-sync-payload.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

// Under Postgres' cache of 64 subtransactions, one savepoint per line.
const BATCH_SIZE = 50;
const MAX_UNACKED = 1000;

const CONTROL_TYPES = new Set(['ack', 'reset', 'complete']);

type DataLine = Exclude<PeerSyncLine, { type: 'ack' | 'reset' | 'complete' }>;

export type LineHandler<T> = { apply(trx: Kysely<DB>, peer: string, data: T): Promise<void> };

export type LineHandlers = { [L in DataLine as L['type']]?: LineHandler<L['data']> };

/** Thrown by a handler to skip a line the peer has no authority to send. */
export class LineRefusedError extends Error {}

export class UnackedLinesError extends Error {}

type Envelope = { type: string; data: unknown; ack?: PeerAck };

type Pending = { envelope?: Envelope; reason?: string };

const isSkippable = (error: unknown) =>
  error instanceof LineRefusedError ||
  (error instanceof Error && error.name === 'PostgresError' && /^2[23]/.test((error as PostgresError).code));

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const describeIssues = ({ issues }: z.ZodError) =>
  issues.map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message)).join('; ');

export class PeerSyncApplier {
  constructor(
    private db: Kysely<DB>,
    private cursors: PeerCursorRepository,
    private logger: LoggingRepository,
    private handlers: LineHandlers,
  ) {
    this.logger.setContext(PeerSyncApplier.name);
  }

  /** Applies a pulled stream; true when it reached `complete` or `reset`. */
  async apply(peer: string, lines: AsyncIterable<unknown>): Promise<boolean> {
    let batch: Pending[] = [];
    let unacked = 0;
    let lastAcked = -1;

    for await (const line of lines) {
      const pending = this.read(line);
      const type = pending.envelope?.type;

      if (type === 'reset') {
        await this.applyBatch(peer, batch.slice(0, lastAcked + 1), true);
        return true;
      }

      batch.push(pending);
      if (!pending.envelope?.ack) {
        if (++unacked >= MAX_UNACKED) {
          throw new UnackedLinesError(`${peer} sent ${MAX_UNACKED} lines without an ack`);
        }
        continue;
      }

      unacked = 0;
      lastAcked = batch.length - 1;
      if (type === 'complete') {
        await this.applyBatch(peer, batch, false);
        return true;
      }
      if (batch.length < BATCH_SIZE) {
        continue;
      }
      await this.applyBatch(peer, batch, false);
      batch = [];
      lastAcked = -1;
    }

    await this.applyBatch(peer, batch.slice(0, lastAcked + 1), false);
    return false;
  }

  private read(line: unknown): Pending {
    const result = LineEnvelopeSchema.safeParse(line);
    return result.success ? { envelope: result.data } : { reason: describeIssues(result.error) };
  }

  private async applyBatch(peer: string, lines: Pending[], reset: boolean) {
    if (lines.length === 0 && !reset) {
      return;
    }
    await this.db.transaction().execute(async (trx) => {
      const acks = new Map<CursorType, PeerAck>();
      for (const { envelope, reason } of lines) {
        if (!envelope) {
          this.logger.warn(`Skipped a line from ${peer}: ${reason}`);
          continue;
        }
        await this.applyLine(trx, peer, envelope);
        if (envelope.ack) {
          acks.set(envelope.ack.type, envelope.ack);
        }
      }
      await (reset ? this.cursors.clear(trx, peer) : this.cursors.save(trx, peer, acks.values().toArray()));
    });
  }

  private async applyLine(trx: Kysely<DB>, peer: string, { type, data }: Envelope) {
    if (!isLineType(type)) {
      this.skip(peer, type, 'unknown line type');
      return;
    }
    const result = LINE_DATA_SCHEMAS[type].safeParse(data);
    if (!result.success) {
      this.skip(peer, type, describeIssues(result.error));
      return;
    }
    if (CONTROL_TYPES.has(type)) {
      return;
    }

    const handler = this.handlers[type as DataLine['type']] as LineHandler<unknown> | undefined;
    if (!handler) {
      throw new Error(`No handler for ${type} lines`);
    }

    await sql`SAVEPOINT line`.execute(trx);
    try {
      await handler.apply(trx, peer, result.data);
    } catch (error) {
      if (!isSkippable(error)) {
        throw error;
      }
      await sql`ROLLBACK TO SAVEPOINT line`.execute(trx);
      this.skip(peer, type, reasonOf(error));
    }
    await sql`RELEASE SAVEPOINT line`.execute(trx);
  }

  private skip(peer: string, type: string, reason: string) {
    this.logger.warn(`Skipped ${type} line from ${peer}: ${reason}`);
  }
}
