import { Kysely, sql } from 'kysely';
import { describeRemoteContentCacheIndex } from 'src/fedimmich/remote-content-cache-index.contract.js';
import { PostgresRemoteContentCacheIndex } from 'src/fedimmich/postgres-remote-content-cache-index.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { getKyselyDB } from 'test/utils.js';

const TABLE = 'fedimmich_remote_content_cache';
const A = 'fedimmich://example.com/asset/1';
const B = 'fedimmich://example.com/asset/2';
const C = 'fedimmich://example.com/asset/3';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const opened: Kysely<any>[] = [];

// A second Kysely instance, so a race runs on separate connections, against the same test database.
const connectTo = async (db: Kysely<any>) => {
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
  const url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
  const other = new Kysely<any>(getKyselyConfig({ connectionType: 'url', url }));
  opened.push(other);
  return other;
};

const newDatabase = async () => {
  const db = await getKyselyDB();
  opened.push(db);
  return db;
};

const ageAllRows = (db: Kysely<any>, ms: number) =>
  sql`UPDATE ${sql.table(TABLE)} SET "createdAt" = "createdAt" - make_interval(secs => ${ms / 1000})`.execute(db);

afterAll(async () => {
  await Promise.all(opened.map((db) => db.destroy()));
});

describeRemoteContentCacheIndex(PostgresRemoteContentCacheIndex.name, async () => {
  const db = await newDatabase();
  return {
    index: new PostgresRemoteContentCacheIndex(db),
    advance: async (ms) => {
      await ageAllRows(db, ms);
    },
  };
});

describe(`${PostgresRemoteContentCacheIndex.name} on two connections`, () => {
  let db: Kysely<any>;
  let one: PostgresRemoteContentCacheIndex;
  let two: PostgresRemoteContentCacheIndex;

  beforeEach(async () => {
    db = await newDatabase();
    one = new PostgresRemoteContentCacheIndex(db);
    two = new PostgresRemoteContentCacheIndex(await connectTo(db));
  });

  it('lets exactly one of two claims for a URI win', async () => {
    const results = await Promise.all([one.claim(id(1), A), two.claim(id(2), A)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('lets exactly one of two take-overs with the same seen id win', async () => {
    await one.claim(id(1), A);
    await ageAllRows(db, 120_000);

    const results = await Promise.all([one.takeOver(A, id(1), id(2), 60_000), two.takeOver(A, id(1), id(3), 60_000)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('lets exactly one of two finishers win', async () => {
    await one.claim(id(1), A);

    const results = await Promise.all([one.markReady(A, id(1), 5), two.markReady(A, id(2), 5)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('skips a row another evictor has locked', async () => {
    for (const [n, uri] of [A, B, C].entries()) {
      await one.claim(id(n + 1), uri);
      await one.markReady(uri, id(n + 1), 10);
      await ageAllRows(db, 1000);
    }

    // Hold a row lock on the oldest row while the other connection evicts.
    const evicted = await db.transaction().execute(async (trx) => {
      await sql`SELECT 1 FROM ${sql.table(TABLE)} WHERE "uri" = ${A} FOR UPDATE`.execute(trx);
      return two.evictOldest(20);
    });

    expect(evicted.map((row) => row.uri)).toEqual([B]);
    await expect(one.find(A)).resolves.toMatchObject({ state: 'ready' });
  });
});
