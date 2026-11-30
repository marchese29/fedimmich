import { Generated, Kysely, sql } from 'kysely';
import type {
  RemoteContentCacheIndex,
  RemoteContentCacheRow,
  RemoteContentCacheState,
} from 'src/fedimmich/remote-content-cache-index.js';

type Tables = {
  fedimmich_remote_content_cache: {
    id: string;
    uri: string;
    state: RemoteContentCacheState;
    size: string | number | null;
    createdAt: Generated<Date>;
  };
};

const TABLE = 'fedimmich_remote_content_cache';
const EVICT_BATCH_SIZE = 100;

// The database's clock, so the application's never gets compared with it.
const ageMs = sql<number>`(extract(epoch from now() - "createdAt") * 1000)::float8`.as('ageMs');

type RowResult = { id: string; uri: string; state: RemoteContentCacheState; size: string | number | null; ageMs: number };

const toRow = (row: RowResult): RemoteContentCacheRow => ({
  id: row.id,
  uri: row.uri,
  state: row.state,
  size: row.size === null ? null : Number(row.size),
  ageMs: row.ageMs,
});

export class PostgresRemoteContentCacheIndex implements RemoteContentCacheIndex {
  private db: Kysely<Tables>;

  constructor(db: Kysely<any>) {
    this.db = db.withTables<Tables>();
  }

  async find(uri: string) {
    const row = await this.db
      .selectFrom(TABLE)
      .select(['id', 'uri', 'state', 'size', ageMs])
      .where('uri', '=', uri)
      .executeTakeFirst();
    return row && toRow(row);
  }

  async claim(id: string, uri: string) {
    const result = await this.db
      .insertInto(TABLE)
      .values({ id, uri, state: 'downloading' })
      .onConflict((oc) => oc.column('uri').doNothing())
      .executeTakeFirst();
    return result.numInsertedOrUpdatedRows === 1n;
  }

  async takeOver(uri: string, seenId: string, newId: string, timeoutMs: number) {
    const result = await this.db
      .updateTable(TABLE)
      .set({ id: newId, createdAt: sql`now()` })
      .where('uri', '=', uri)
      .where('id', '=', seenId)
      .where('state', '=', 'downloading')
      .where(sql<boolean>`"createdAt" < now() - make_interval(secs => ${timeoutMs / 1000})`)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async markReady(uri: string, id: string, size: number) {
    const result = await this.db
      .updateTable(TABLE)
      .set({ id, state: 'ready', size })
      .where('uri', '=', uri)
      .where('state', '=', 'downloading')
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async remove(id: string) {
    const result = await this.db.deleteFrom(TABLE).where('id', '=', id).executeTakeFirst();
    return result.numDeletedRows === 1n;
  }

  async removeByUri(uri: string) {
    const row = await this.db
      .deleteFrom(TABLE)
      .where('uri', '=', uri)
      .returning(['id', 'uri', 'state', 'size', ageMs])
      .executeTakeFirst();
    return row && toRow(row);
  }

  async evictOldest(maxBytes: number) {
    return this.db.transaction().execute(async (trx) => {
      const { total } = await trx
        .selectFrom(TABLE)
        .select(sql<string>`coalesce(sum("size"), 0)`.as('total'))
        .where('state', '=', 'ready')
        .executeTakeFirstOrThrow();

      let excess = Number(total) - maxBytes;
      if (excess <= 0) {
        return [];
      }

      // Rows locked by another evictor are skipped. This transaction's own locks do not
      // stop a repeat select, so each batch starts after the last row of the one before.
      const selected: RowResult[] = [];
      let after: { createdAt: Date; id: string } | undefined;
      while (excess > 0) {
        let query = trx
          .selectFrom(TABLE)
          .select(['id', 'uri', 'state', 'size', 'createdAt', ageMs])
          .where('state', '=', 'ready')
          .orderBy('createdAt')
          .orderBy('id')
          .limit(EVICT_BATCH_SIZE)
          .forUpdate()
          .skipLocked();
        if (after) {
          query = query.where(({ eb, refTuple, tuple }) =>
            eb(refTuple('createdAt', 'id'), '>', tuple(after!.createdAt, after!.id)),
          );
        }

        const batch = await query.execute();
        for (const row of batch) {
          if (excess <= 0) {
            break;
          }
          selected.push(row);
          excess -= Number(row.size ?? 0);
        }
        if (batch.length < EVICT_BATCH_SIZE) {
          break;
        }
        after = batch.at(-1);
      }

      if (selected.length > 0) {
        await trx
          .deleteFrom(TABLE)
          .where(
            'id',
            'in',
            selected.map((row) => row.id),
          )
          .execute();
      }
      return selected.map((row) => toRow(row));
    });
  }
}
