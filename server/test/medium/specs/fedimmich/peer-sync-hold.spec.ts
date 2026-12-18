import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { PeerSyncLine, SyncRequestSchema } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, wait } from 'test/utils.js';

let db: Kysely<DB>;
let waker: PeerSyncWaker;
let sut: PeerSyncService;
let instances = 0;

beforeAll(async () => {
  db = await getKyselyDB();
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
  const url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
  const config = { getEnv: () => ({ database: { config: { connectionType: 'url', url } } }) };
  waker = new PeerSyncWaker(config as unknown as ConfigRepository, LoggingRepository.create());
  sut = new PeerSyncService(new PeerSyncRepository(db), LoggingRepository.create(), waker);
});

afterAll(async () => {
  await waker.onModuleDestroy();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
  waker.holdMs = 5000;
  waker.settleMs = 50;
});

const cursorsOf = (lines: PeerSyncLine[]) => {
  const latest = new Map<string, string>();
  for (const line of lines) {
    if (line.ack) {
      latest.set(line.ack.split('|', 1)[0], line.ack);
    }
  }
  return latest.values().toArray();
};

/** Resolves once the next stream starts holding its response. */
const holding = () =>
  new Promise<void>((resolve) => {
    const waitForChange = waker.waitForChange.bind(waker);
    vi.spyOn(waker, 'waitForChange').mockImplementationOnce((...args) => {
      resolve();
      return waitForChange(...args);
    });
  });

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const peer = `p${++instances}.hold.example`;
  const { user: owner } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: owner.id });
  const peerUser = await insertShadowUser(db, { instance: peer, name: randomUUID() });
  await ctx.newAlbumUser({ albumId: album.id, userId: peerUser });
  const { user: member } = await ctx.newUser();
  await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
  const { asset } = await ctx.newAsset({ ownerId: owner.id });
  await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

  const pull = async (cursors: string[] = [], response = new PassThrough()) => {
    await wait(2);
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const start = Date.now();
    await sut.stream(peer, SyncRequestSchema.parse({ cursors }).cursors, response);
    const lines = Buffer.concat(chunks)
      .toString()
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => JSON.parse(text) as PeerSyncLine);
    return { lines, ms: Date.now() - start };
  };

  const { lines } = await pull();
  return { ctx, owner, member, album, cursors: cursorsOf(lines), pull };
};

describe('PeerSyncService held response', () => {
  it('answers with a bare complete after holdMs when nothing changes', async () => {
    const { cursors, pull } = await setup();
    waker.holdMs = 300;
    const waitForChange = vi.spyOn(waker, 'waitForChange');

    const { lines, ms } = await pull(cursors);

    expect(lines).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
    await expect(waitForChange.mock.results.at(-1)?.value).resolves.toBe(false);
    expect(ms).toBeGreaterThanOrEqual(250);
  });

  it('answers with the link added during the hold', async () => {
    const { ctx, owner, album, cursors, pull } = await setup();
    const held = holding();
    const pulled = pull(cursors);
    await held;

    const { asset } = await ctx.newAsset({ ownerId: owner.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    const { lines, ms } = await pulled;

    expect(lines.filter((line) => line.type === 'link').map((line) => line.data.assetId)).toEqual([asset.id]);
    expect(lines.at(-1)?.type).toBe('complete');
    expect(ms).toBeLessThan(waker.holdMs);
  });

  it('answers with an album renamed during the hold', async () => {
    const { album, cursors, pull } = await setup();
    const held = holding();
    const pulled = pull(cursors);
    await held;

    await db.updateTable('album').set({ albumName: 'Renamed' }).where('id', '=', album.id).execute();
    const { lines, ms } = await pulled;

    expect(lines.filter((line) => line.type === 'album').map((line) => line.data.name)).toEqual(['Renamed']);
    expect(ms).toBeLessThan(waker.holdMs);
  });

  it('answers with a member removed during the hold', async () => {
    const { member, album, cursors, pull } = await setup();
    const held = holding();
    const pulled = pull(cursors);
    await held;

    await db.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', member.id).execute();
    const { lines, ms } = await pulled;

    expect(lines.filter((line) => line.type === 'memberDelete').map((line) => line.data.userId)).toEqual([member.id]);
    expect(ms).toBeLessThan(waker.holdMs);
  });

  it.each(['user', 'asset', 'asset_exif', 'asset_file', 'asset_edit', 'album', 'album_user', 'album_asset'])(
    'wakes on a write to %s',
    async (table) => {
      const mark = await waker.mark();

      await sql`DELETE FROM ${sql.table(table)} WHERE false`.execute(db);

      await vi.waitFor(async () => expect(await waker.mark()).toBeGreaterThan(mark));
    },
  );

  it('returns without writing when the response closes during the hold', async () => {
    const { cursors, pull } = await setup();
    const response = new PassThrough();
    const held = holding();
    const pulled = pull(cursors, response);
    await held;

    response.destroy();
    const { lines, ms } = await pulled;

    expect(lines).toEqual([]);
    expect(ms).toBeLessThan(waker.holdMs);
  });
});
