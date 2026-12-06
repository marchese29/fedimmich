import { Kysely } from 'kysely';
import z from 'zod';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import type { PeerNotice, PeerNotifierLike, ResponseNotifier } from 'src/fedimmich/peer-notifier.js';
import { LINE_DATA_SCHEMAS, LineEnvelopeSchema, LineType, isLineType } from 'src/fedimmich/peer-sync-line.schema.js';
import { CursorType, PeerAck, PeerSyncLine } from 'src/fedimmich/peer-sync-payload.js';
import { DB } from 'src/schema/index.js';

export const BATCH_SIZE = 1000;
export const MAX_UNACKED = 1000;

const CONTROL_TYPES = new Set<string>(['ack', 'reset', 'complete']);

type DataLine = Exclude<PeerSyncLine, { type: 'ack' | 'reset' | 'complete' }>;

export type LineHandler<T> = { apply(trx: Kysely<DB>, peer: string, data: T): Promise<PeerNotice | void> };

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
    private cursors: PeerCursorRepository,
    private handlers: LineHandlers,
    private notifier: PeerNotifierLike,
  ) {}

  /** True when the stream reached `complete` or `reset`. */
  async apply(peer: string, lines: AsyncIterable<unknown>): Promise<boolean> {
    const notifier = this.notifier.forResponse();
    let batch: Line[] = [];
    let unacked = 0;
    let lastAcked = -1;

    for await (const raw of lines) {
      const line = this.parse(peer, raw);

      if (line.type === 'reset') {
        await this.applyBatch(peer, batch.slice(0, lastAcked + 1), true, notifier);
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
        await this.applyBatch(peer, batch, false, notifier);
        return true;
      }
      if (batch.length < BATCH_SIZE) {
        continue;
      }
      await this.applyBatch(peer, batch, false, notifier);
      batch = [];
      lastAcked = -1;
    }

    await this.applyBatch(peer, batch.slice(0, lastAcked + 1), false, notifier);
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

  private async applyBatch(peer: string, lines: Line[], reset: boolean, notifier: ResponseNotifier) {
    if (lines.length === 0 && !reset) {
      return;
    }
    const notices: PeerNotice[] = [];
    await this.db.transaction().execute(async (trx) => {
      const acks = new Map<CursorType, PeerAck>();
      for (const { type, data, ack } of lines) {
        if (!CONTROL_TYPES.has(type)) {
          const notice = await this.handlerFor(type).apply(trx, peer, data);
          if (notice) {
            notices.push(notice);
          }
        }
        if (ack) {
          acks.set(ack.type, ack);
        }
      }
      await (reset ? this.cursors.clear(trx, peer) : this.cursors.save(trx, peer, acks.values().toArray()));
    });
    await notifier.notify(notices);
  }

  private handlerFor(type: LineType) {
    const handler = this.handlers[type as DataLine['type']] as LineHandler<unknown> | undefined;
    if (!handler) {
      throw new Error(`No handler for ${type} lines`);
    }
    return handler;
  }
}
