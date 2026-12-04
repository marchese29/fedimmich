import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import {
  LineHandler,
  LineHandlers,
  LineRefusedError,
  PeerSyncApplier,
  UnackedLinesError,
} from 'src/fedimmich/peer-sync-applier.js';
import { PeerSyncLine, SyncRequestSchema, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

type LinkData = { albumId: string; assetId: string };

let db: Kysely<DB>;
let instances = 0;

beforeAll(async () => {
  db = await getKyselyDB();
  await sql`CREATE TABLE IF NOT EXISTS applier_scratch (peer text, id text, PRIMARY KEY (peer, id))`.execute(db);
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
});

/** A v7 UUID that sorts by `n`. */
const idAt = (n: number) => {
  const hex = (Date.UTC(2026, 0, 1) + n).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
};

const assetId = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

const ALBUM = '00000000-0000-4000-8000-ffffffffffff';

const link = (n: number, acked = true) => ({
  type: 'link',
  data: { albumId: ALBUM, assetId: assetId(n) },
  ...(acked && { ack: toAck('link', idAt(n)) }),
});

const links = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => link(from + i));

const streamOf = (lines: unknown[]): AsyncIterable<unknown> => Readable.from(lines);

const setup = (overrides: LineHandlers = {}) => {
  const peer = `p${++instances}.applier.example`;
  const logger = { setContext: vi.fn(), warn: vi.fn() };
  const cursors = new PeerCursorRepository(db);
  const applied: string[] = [];

  const insert = (trx: Kysely<DB>, id: string) =>
    sql`INSERT INTO applier_scratch (id, peer) VALUES (${id}, ${peer})`.execute(trx);

  const recordLink: LineHandler<LinkData> = {
    apply: async (trx, _peer, { assetId }) => {
      applied.push(assetId);
      await insert(trx, assetId);
    },
  };

  const sut = new PeerSyncApplier(db, cursors, logger as unknown as LoggingRepository, {
    link: recordLink,
    ...overrides,
  });

  const rows = async () => {
    const { rows } = await sql<{
      id: string;
    }>`SELECT id FROM applier_scratch WHERE peer = ${peer} ORDER BY id`.execute(db);
    return rows.map(({ id }) => id);
  };

  const apply = (lines: unknown[]) => sut.apply(peer, streamOf(lines));

  const warnings = () => logger.warn.mock.calls.map(([message]) => message as string);

  return { peer, sut, cursors, applied, insert, rows, apply, warnings };
};

describe(PeerSyncApplier.name, () => {
  it('moves the cursors with each batch', async () => {
    const { peer, cursors, rows, apply } = setup();
    const user = { type: 'ack', data: {}, ack: toAck('user', idAt(1)) };

    await expect(apply([user, ...links(1, 120)])).resolves.toBe(false);

    expect(await rows()).toHaveLength(120);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(120)), toAck('user', idAt(1))]);
  });

  it('commits a batch before reading the next', async () => {
    const { peer, cursors, sut } = setup();
    const seen: string[][] = [];
    async function* watched() {
      for (const line of links(1, 60)) {
        if (line.data.assetId === assetId(55)) {
          seen.push(await cursors.get(peer));
        }
        yield line;
      }
    }

    await sut.apply(peer, watched());

    expect(seen).toEqual([[toAck('link', idAt(50))]]);
  });

  it('skips a line that fails its schema and moves its cursor', async () => {
    const { peer, cursors, rows, apply, warnings } = setup();
    const bad = { ...link(2), data: { albumId: ALBUM, assetId: 'nope' } };

    await apply([link(1), bad, link(3)]);

    expect(await rows()).toEqual([assetId(1), assetId(3)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(3))]);
    expect(warnings()).toEqual([expect.stringContaining(`link line from ${peer}`)]);
  });

  it('skips a line the handler refuses', async () => {
    const recordLink: LineHandler<LinkData> = {
      apply: async (trx, _peer, { assetId: id }) => {
        await insert(trx, id);
        if (id === assetId(2)) {
          throw new LineRefusedError('not the owner');
        }
      },
    };
    const { peer, cursors, rows, apply, warnings, insert } = setup({ link: recordLink });

    await apply(links(1, 3));

    expect(await rows()).toEqual([assetId(1), assetId(3)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(3))]);
    expect(warnings()).toEqual([expect.stringContaining('not the owner')]);
  });

  it('rolls back only the line that breaks a constraint', async () => {
    const recordLink: LineHandler<LinkData> = {
      apply: async (trx, _peer, { assetId: id }) => {
        await insert(trx, id);
        if (id === assetId(2)) {
          await insert(trx, id);
        }
      },
    };
    const { peer, cursors, rows, apply, warnings, insert } = setup({ link: recordLink });

    await apply(links(1, 3));

    expect(await rows()).toEqual([assetId(1), assetId(3)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(3))]);
    expect(warnings()).toHaveLength(1);
  });

  it('keeps earlier batches when a later one fails', async () => {
    const recordLink: LineHandler<LinkData> = {
      apply: async (trx, _peer, { assetId: id }) => {
        await insert(trx, id);
        if (id === assetId(70)) {
          throw new Error('disk full');
        }
      },
    };
    const { peer, cursors, rows, apply, insert } = setup({ link: recordLink });

    await expect(apply(links(1, 120))).rejects.toThrow('disk full');

    expect(await rows()).toEqual(links(1, 50).map((line) => line.data.assetId));
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(50))]);
  });

  it('applies an unacked line with its acked line, and drops it at the end of the stream', async () => {
    const { peer, cursors, rows, apply } = setup();

    await apply([link(1, false), link(2), link(3, false)]);

    expect(await rows()).toEqual([assetId(1), assetId(2)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(2))]);
  });

  it('skips a line with a bad envelope and moves no cursor', async () => {
    const { peer, cursors, rows, apply, warnings } = setup();

    await apply([link(1), 'not a line', { ...link(2), ack: 'link|nope|' }, link(3, false)]);

    expect(await rows()).toEqual([assetId(1)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(1))]);

    await apply([link(4), 'not a line', link(5)]);

    expect(await rows()).toEqual([assetId(1), assetId(4), assetId(5)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(5))]);
    expect(warnings()).toHaveLength(1);
  });

  it('skips an unknown line type and moves its cursor', async () => {
    const { peer, cursors, apply, warnings } = setup();

    await apply([{ type: 'hologram', data: {}, ack: toAck('link', idAt(1)) }]);

    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(1))]);
    expect(warnings()).toEqual([expect.stringContaining('unknown line type')]);
  });

  it('fails the pull after too many unacked lines', async () => {
    const { peer, cursors, rows, apply } = setup();
    const unacked = Array.from({ length: 1000 }, (_, i) => link(i + 2, false));

    await expect(apply([link(1), ...unacked, link(2000)])).rejects.toThrow(UnackedLinesError);

    expect(await rows()).toEqual([]);
    expect(await cursors.get(peer)).toEqual([]);
  });

  it('fails the batch when a line type has no handler', async () => {
    const { peer, cursors, rows, apply } = setup();
    const albumDelete = { type: 'albumDelete', data: { albumId: ALBUM }, ack: toAck('albumDelete', idAt(2)) };

    await expect(apply([link(1), albumDelete])).rejects.toThrow('No handler for albumDelete lines');

    expect(await rows()).toEqual([]);
    expect(await cursors.get(peer)).toEqual([]);
  });

  it('reports complete', async () => {
    const { apply } = setup();

    await expect(apply([link(1), { type: 'complete', data: {}, ack: toAck('complete', idAt(2)) }])).resolves.toBe(
      true,
    );
  });

  it('clears only this instance on reset', async () => {
    const first = setup();
    const second = setup();
    await first.apply(links(1, 2));
    await second.apply(links(3, 4));

    await expect(first.apply([{ type: 'reset', data: {} }, link(5)])).resolves.toBe(true);

    expect(await first.cursors.get(first.peer)).toEqual([]);
    expect(await second.cursors.get(second.peer)).toEqual([toAck('link', idAt(4))]);
    expect(first.applied).not.toContain(assetId(5));
  });

  it('pulls nothing new after applying a full stream', async () => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const record: LineHandler<unknown> = { apply: () => Promise.resolve() };
    const handlers: LineHandlers = {
      user: record,
      userDelete: record,
      asset: record,
      album: record,
      albumDelete: record,
      member: record,
      memberDelete: record,
      link: record,
      linkDelete: record,
    };
    const { peer, cursors, apply, warnings } = setup(handlers);
    const service = new PeerSyncService(new PeerSyncRepository(db), LoggingRepository.create());

    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const peerUser = randomUUID();
    await new ShadowUserRepository(db).upsert({ instance: peer, userId: peerUser, handle: `u@${peer}`, name: 'u' });
    await ctx.newAlbumUser({ albumId: album.id, userId: peerUser });
    const { asset } = await ctx.newAsset({ ownerId: owner.id, checksum: randomBytes(20) });
    await wait(2);
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const pull = async () => {
      await wait(2);
      const response = new PassThrough();
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      const request = SyncRequestSchema.parse({ cursors: await cursors.get(peer) });
      await service.stream(peer, request.cursors, response);
      return Buffer.concat(chunks)
        .toString()
        .split('\n')
        .filter((text) => text !== '')
        .map((text) => JSON.parse(text) as PeerSyncLine);
    };

    const first = await pull();
    expect(first.map((line) => line.type)).toEqual(expect.arrayContaining(['user', 'asset', 'album', 'member', 'link']));
    await expect(apply(first)).resolves.toBe(true);

    expect(warnings()).toEqual([]);
    expect(await pull()).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
  });
});
