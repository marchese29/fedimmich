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

/** Advisory lock id. Outside the range of Immich's `DatabaseLock` values. */
export const REMOTE_CONTENT_CACHE_EVICTION_LOCK = 73_431_001;

// The database's clock, so the application's never gets compared with it.
const ageMsExpression = sql<number>`(extract(epoch from now() - "createdAt") * 1000)::float8`;
const ageMs = ageMsExpression.as('ageMs');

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
      // Waits for any other evictor. The sum below is a later statement, so it sees every row
      // committed while this one waited.
      await sql`SELECT pg_advisory_xact_lock(${REMOTE_CONTENT_CACHE_EVICTION_LOCK})`.execute(trx);

      // A row goes while the ready bytes older than it are still short of the excess.
      const { rows } = await sql<RowResult>`
        WITH "ready" AS (
          SELECT "id", sum("size") OVER (ORDER BY "createdAt", "id") - "size" AS "olderBytes", "size"
          FROM ${sql.table(TABLE)}
          WHERE "state" = 'ready'
        ), "deleted" AS (
          DELETE FROM ${sql.table(TABLE)} AS "t"
          USING "ready"
          WHERE "t"."id" = "ready"."id"
            AND "ready"."olderBytes" < (SELECT coalesce(sum("size"), 0) FROM "ready") - ${maxBytes}
          RETURNING "t".*
        )
        SELECT "id", "uri", "state", "size", ${ageMsExpression} AS "ageMs"
        FROM "deleted"
        ORDER BY "createdAt", "id"`.execute(trx);
      return rows.map((row) => toRow(row));
    });
  }
}
