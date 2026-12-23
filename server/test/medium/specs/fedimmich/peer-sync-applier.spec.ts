import { Kysely, sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { NullPeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import {
  BATCH_SIZE,
  InvalidLineError,
  LineHandler,
  LineHandlers,
  MAX_UNACKED,
  PeerSyncApplier,
  UnackedLinesError,
} from 'src/fedimmich/peer-sync-applier.js';
import { PeerSyncLine, SyncRequestSchema, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, newNoHoldWaker, wait } from 'test/utils.js';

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
  data: { albumId: ALBUM, assetId: assetId(n), assetInstance: 'a.example' },
  ...(acked && { ack: toAck('link', idAt(n)) }),
});

const links = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => link(from + i));

const streamOf = (lines: unknown[]): AsyncIterable<unknown> => Readable.from(lines);

const setup = (overrides: LineHandlers = {}) => {
  const peer = `p${++instances}.applier.example`;
  const cursors = new PeerCursorRepository(db);
  const applied: string[] = [];

  const insert = (trx: Kysely<DB>, id: string) =>
    sql`INSERT INTO applier_scratch (id, peer) VALUES (${id}, ${peer})`.execute(trx);

  const recordLink: LineHandler<LinkData> = {
    apply: async (trx, _peer, lines) => {
      for (const { assetId } of lines) {
        applied.push(assetId);
        await insert(trx, assetId);
      }
      return [];
    },
  };

  const sut = new PeerSyncApplier(db, cursors, { link: recordLink, ...overrides }, new NullPeerEffectRunner());

  const rows = async () => {
    const { rows } = await sql<{
      id: string;
    }>`SELECT id FROM applier_scratch WHERE peer = ${peer} ORDER BY id`.execute(db);
    return rows.map(({ id }) => id);
  };

  const apply = (lines: unknown[]) => sut.apply(peer, streamOf(lines));

  return { peer, sut, cursors, applied, insert, rows, apply };
};

describe(PeerSyncApplier.name, () => {
  it('moves the cursors with each batch', async () => {
    const { peer, cursors, rows, apply } = setup();
    const user = { type: 'ack', data: {}, ack: toAck('user', idAt(1)) };
    const last = BATCH_SIZE + 20;

    await expect(apply([user, ...links(1, last)])).resolves.toBe(false);

    expect(await rows()).toHaveLength(last);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(last)), toAck('user', idAt(1))]);
  });

  it('hands consecutive lines of one type to their handler as a run, control lines included', async () => {
    const runs: { type: string; ids: string[] }[] = [];
    const recording = (type: string): LineHandler<LinkData> => ({
      apply: (_trx, _peer, lines) => {
        runs.push({ type, ids: lines.map(({ assetId: id }) => id) });
        return Promise.resolve([]);
      },
    });
    const { apply } = setup({ link: recording('link'), linkDelete: recording('linkDelete') });
    const unlink = (n: number) => ({ ...link(n), type: 'linkDelete' });
    const control = { type: 'ack', data: {}, ack: toAck('user', idAt(1)) };

    await apply([link(1), link(2), control, link(3), unlink(4), unlink(5), link(6)]);

    expect(runs).toEqual([
      { type: 'link', ids: [assetId(1), assetId(2), assetId(3)] },
      { type: 'linkDelete', ids: [assetId(4), assetId(5)] },
      { type: 'link', ids: [assetId(6)] },
    ]);
  });

  it('commits a batch before reading the next', async () => {
    const { peer, cursors, sut } = setup();
    const seen: string[][] = [];
    async function* watched() {
      for (const line of links(1, BATCH_SIZE + 10)) {
        if (line.data.assetId === assetId(BATCH_SIZE + 5)) {
          seen.push(await cursors.get(peer));
        }
        yield line;
      }
    }

    await sut.apply(peer, watched());

    expect(seen).toEqual([[toAck('link', idAt(BATCH_SIZE))]]);
  });

  it.each([
    { name: 'a bad envelope', line: 'not a line' },
    { name: 'a bad ack', line: { ...link(2), ack: 'link|nope|' } },
    { name: 'an unknown type', line: { type: 'hologram', data: {}, ack: toAck('link', idAt(2)) } },
    { name: 'data that fails its schema', line: { ...link(2), data: { albumId: ALBUM, assetId: 'nope' } } },
  ])('fails the batch on $name', async ({ line }) => {
    const { peer, cursors, rows, apply } = setup();

    await expect(apply([link(1), line, link(3)])).rejects.toThrow(InvalidLineError);

    expect(await rows()).toEqual([]);
    expect(await cursors.get(peer)).toEqual([]);
  });

  it('keeps earlier batches when a later one fails', async () => {
    const recordLink: LineHandler<LinkData> = {
      apply: async (trx, _peer, lines) => {
        for (const { assetId: id } of lines) {
          await insert(trx, id);
          if (id === assetId(BATCH_SIZE + 10)) {
            throw new Error('disk full');
          }
        }
        return [];
      },
    };
    const { peer, cursors, rows, apply, insert } = setup({ link: recordLink });

    await expect(apply(links(1, BATCH_SIZE + 20))).rejects.toThrow('disk full');

    expect(await rows()).toEqual(links(1, BATCH_SIZE).map((line) => line.data.assetId));
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(BATCH_SIZE))]);
  });

  it('hands effects to the session only after their batch commits', async () => {
    const seen: string[][] = [];
    const run = vi.fn(async () => {
      seen.push(await cursors.get(peer));
    });
    const affecting: LineHandler<LinkData> = {
      apply: async (trx, _peer, lines) => {
        for (const { assetId: id } of lines) {
          await insert(trx, id);
        }
        return lines.map(({ assetId: id }) => ({ type: 'assets' as const, albumId: id }));
      },
    };
    const { peer, cursors, insert } = setup();
    const finish = vi.fn(() => Promise.resolve());
    const sut = new PeerSyncApplier(db, cursors, { link: affecting }, { forResponse: () => ({ run, finish }) });

    await sut.apply(peer, streamOf(links(1, 3)));

    expect(run).toHaveBeenCalledExactlyOnceWith([
      { type: 'assets', albumId: assetId(1) },
      { type: 'assets', albumId: assetId(2) },
      { type: 'assets', albumId: assetId(3) },
    ]);
    expect(seen).toEqual([[toAck('link', idAt(3))]]);
  });

  it('hands nothing to the session for a rolled-back batch', async () => {
    const run = vi.fn();
    const failing: LineHandler<LinkData> = {
      apply: () => Promise.reject(new Error('disk full')),
    };
    const { peer, cursors } = setup();
    const finish = vi.fn(() => Promise.resolve());
    const sut = new PeerSyncApplier(db, cursors, { link: failing }, { forResponse: () => ({ run, finish }) });

    await expect(sut.apply(peer, streamOf(links(1, 2)))).rejects.toThrow('disk full');

    expect(run).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledOnce();
  });

  it('finishes the response once, after its last batch commits', async () => {
    const run = vi.fn(() => Promise.resolve());
    const seen: string[][] = [];
    const finish = vi.fn(async () => {
      seen.push(await cursors.get(peer));
    });
    const { peer, cursors } = setup();
    const noop: LineHandler<LinkData> = { apply: () => Promise.resolve([]) };
    const sut = new PeerSyncApplier(db, cursors, { link: noop }, { forResponse: () => ({ run, finish }) });
    const last = BATCH_SIZE + 10;

    await sut.apply(peer, streamOf(links(1, last)));

    expect(run).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledOnce();
    expect(seen).toEqual([[toAck('link', idAt(last))]]);
  });

  it('applies an unacked line with its acked line, and drops it at the end of the stream', async () => {
    const { peer, cursors, rows, apply } = setup();

    await apply([link(1, false), link(2), link(3, false)]);

    expect(await rows()).toEqual([assetId(1), assetId(2)]);
    expect(await cursors.get(peer)).toEqual([toAck('link', idAt(2))]);
  });

  it('fails the pull after too many unacked lines', async () => {
    const { peer, cursors, rows, apply } = setup();
    const unacked = Array.from({ length: MAX_UNACKED }, (_, i) => link(i + 2, false));

    await expect(apply([link(1), ...unacked, link(MAX_UNACKED + 2)])).rejects.toThrow(UnackedLinesError);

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

    await expect(apply([link(1), { type: 'complete', data: {}, ack: toAck('complete', idAt(2)) }])).resolves.toBe(true);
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
    const record: LineHandler<unknown> = { apply: () => Promise.resolve([]) };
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
    const { peer, cursors, apply } = setup(handlers);
    const service = new PeerSyncService(new PeerSyncRepository(db), LoggingRepository.create(), newNoHoldWaker());

    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const peerUser = await insertShadowUser(db, { instance: peer, name: 'u' });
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
    expect(first.map((line) => line.type)).toEqual(
      expect.arrayContaining(['user', 'asset', 'album', 'member', 'link']),
    );
    await expect(apply(first)).resolves.toBe(true);

    expect(await pull()).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
  });
});
