import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import type { ByteRange, RemoteFetcher, RemoteFile } from 'src/fedimmich/fetch.js';
import { MemoryRemoteContentCacheIndex } from 'src/fedimmich/memory-remote-content-cache-index.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import type { RemoteContentCacheIndex } from 'src/fedimmich/remote-content-cache-index.js';

const HOUR = 60 * 60 * 1000;
const asset = (n: number) => `0a1b2c3d-4e5f-6789-abcd-ef01234567${String(n).padStart(2, '0')}`;
const uriOf = (n: number) => `fedimmich://b.example/${asset(n)}/original.jpg`;
const DATA = Buffer.from('0123456789');

class CountingFetcher implements RemoteFetcher {
  calls = 0;
  private reached!: () => void;
  /** Resolves when `fetch` is first called. */
  called = new Promise<void>((resolve) => (this.reached = resolve));
  private open!: () => void;
  private gate: Promise<void> | undefined;

  constructor(private inner: RemoteFetcher) {}

  /** Holds every fetch until `openGate`. */
  closeGate() {
    this.gate = new Promise<void>((resolve) => (this.open = resolve));
  }

  openGate() {
    this.open();
  }

  async fetch(uri: string, range?: ByteRange): Promise<RemoteFile> {
    this.calls++;
    this.reached();
    await this.gate;
    return this.inner.fetch(uri, range);
  }
}

const listFiles = async (dir: string) => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
};

describe(RemoteContentCache.name, () => {
  let root: string;
  let peer: string;
  let cacheDir: string;
  let time: number;
  let index: MemoryRemoteContentCacheIndex;
  let fetcher: CountingFetcher;
  let cache: RemoteContentCache;
  const logger = { warn: vi.fn() };

  const place = async (n: number) => {
    const path = join(peer, 'b.example', asset(n), 'original.jpg');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, DATA);
  };

  const expectNothingLeft = async () => {
    await expect(index.find(uriOf(1))).resolves.toBeUndefined();
    expect(await listFiles(join(cacheDir, 'tmp'))).toEqual([]);
    expect(await listFiles(join(cacheDir, 'pins'))).toEqual([]);
    expect(await listFiles(join(cacheDir, 'files'))).toEqual([]);
  };

  const fill = async (count: number) => {
    const pins = [];
    for (let n = 1; n <= count; n++) {
      await place(n);
      time += 1000;
      pins.push(await cache.acquire(uriOf(n)));
    }
    return pins;
  };

  const newCache = (overrides: { index?: RemoteContentCacheIndex; fetcher?: RemoteFetcher; maxBytes?: number } = {}) =>
    new RemoteContentCache({
      dir: cacheDir,
      index: overrides.index ?? index,
      fetcher: overrides.fetcher ?? fetcher,
      maxBytes: overrides.maxBytes ?? 1000,
      logger,
      now: () => time,
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fedimmich-cache-'));
    peer = join(root, 'peer');
    cacheDir = join(root, 'cache');
    time = 1_700_000_000_000;
    index = new MemoryRemoteContentCacheIndex(() => time);
    fetcher = new CountingFetcher(new DirectoryFetcher(peer));
    cache = newCache();
    logger.warn.mockClear();
    await place(1);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('downloads on a miss and serves from disk on a hit', async () => {
    const first = await cache.acquire(uriOf(1));
    const second = await cache.acquire(uriOf(1));

    expect(await readFile(first.path)).toEqual(DATA);
    expect(await readFile(second.path)).toEqual(DATA);
    expect(first.path).not.toBe(second.path);
    expect(first.path.endsWith('.jpg')).toBe(true);
    expect(fetcher.calls).toBe(1);
    await expect(index.find(uriOf(1))).resolves.toMatchObject({ state: 'ready', size: DATA.length });
  });

  it('keeps a pin readable after the cached file is evicted, and release removes the pin', async () => {
    const pin = await cache.acquire(uriOf(1));

    await cache.evict(uriOf(1));

    await expect(index.find(uriOf(1))).resolves.toBeUndefined();
    expect(await listFiles(join(cacheDir, 'files'))).toEqual([]);
    expect(await readFile(pin.path)).toEqual(DATA);

    await pin.release();
    await pin.release();
    expect(await listFiles(join(cacheDir, 'pins'))).toEqual([]);
  });

  it('stores an avatar as avatar.<ext> under the peer, id prefix directories and id', async () => {
    const avatar = `fedimmich://b.example/user/${asset(7)}/1764371000000.png`;
    const path = join(peer, 'b.example', 'user', asset(7), '1764371000000.png');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, DATA);

    await cache.acquire(avatar);

    const [file] = await listFiles(join(cacheDir, 'files'));
    const row = await index.find(avatar);
    expect(file).toBe(
      join(cacheDir, 'files', 'b.example', row!.id.slice(0, 2), row!.id.slice(2, 4), `${row!.id}-avatar.png`),
    );
  });

  it('fetches once for concurrent misses in one cache', async () => {
    fetcher.closeGate();
    const pins = Promise.all([cache.acquire(uriOf(1)), cache.acquire(uriOf(1)), cache.acquire(uriOf(1))]);
    await fetcher.called;
    fetcher.openGate();

    const results = await pins;

    expect(fetcher.calls).toBe(1);
    expect(new Set(results.map((pin) => pin.path)).size).toBe(3);
    for (const pin of results) {
      expect(await readFile(pin.path)).toEqual(DATA);
    }
    await Promise.all(results.map((pin) => pin.release()));
    expect(await listFiles(join(cacheDir, 'pins'))).toEqual([]);
  });

  describe('two processes sharing an index and a directory', () => {
    it('lets the first finisher win and the second serve its caller then drop its copy', async () => {
      const fetcherB = new CountingFetcher(new DirectoryFetcher(peer));
      const cacheB = newCache({ fetcher: fetcherB });
      fetcher.closeGate();
      fetcherB.closeGate();

      const pinA = cache.acquire(uriOf(1));
      const pinB = cacheB.acquire(uriOf(1));
      await Promise.all([fetcher.called, fetcherB.called]);

      fetcherB.openGate();
      const b = await pinB;
      const winner = await index.find(uriOf(1));
      fetcher.openGate();
      const a = await pinA;

      expect(winner?.state).toBe('ready');
      await expect(index.find(uriOf(1))).resolves.toMatchObject({ id: winner!.id });
      const cached = await listFiles(join(cacheDir, 'files'));
      expect(cached).toHaveLength(1);
      expect(cached[0]).toContain(winner!.id);
      expect(await readFile(a.path)).toEqual(DATA);
      expect(await readFile(b.path)).toEqual(DATA);
    });

    it('downloads over a stale downloading row left by a dead process', async () => {
      await index.claim('00000000-0000-4000-8000-000000000001', uriOf(1));

      const pin = await cache.acquire(uriOf(1));

      expect(await readFile(pin.path)).toEqual(DATA);
      await expect(index.find(uriOf(1))).resolves.toMatchObject({ state: 'ready' });
      expect(await listFiles(join(cacheDir, 'files'))).toHaveLength(1);
    });
  });

  describe('failures', () => {
    it('rejects a short download and leaves nothing behind', async () => {
      const short: RemoteFetcher = {
        fetch: () => Promise.resolve({ stream: Readable.from([Buffer.from('abc')]), length: 10, totalLength: 10 }),
      };
      cache = newCache({ fetcher: short });

      await expect(cache.acquire(uriOf(1))).rejects.toThrow(/Short download/);
      await expectNothingLeft();
    });

    it('passes a fetch error to every waiter and leaves nothing behind', async () => {
      const failing: RemoteFetcher = { fetch: () => Promise.reject(new Error('peer down')) };
      cache = newCache({ fetcher: failing });

      const results = await Promise.allSettled([cache.acquire(uriOf(1)), cache.acquire(uriOf(1))]);

      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      await expectNothingLeft();
    });

    it('keeps the ENOENT code of a missing remote file', async () => {
      await expect(cache.acquire(uriOf(2))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('repairs a ready row whose file is gone', async () => {
      await index.claim('00000000-0000-4000-8000-000000000001', uriOf(1));
      await index.markReady(uriOf(1), '00000000-0000-4000-8000-000000000001', 10);

      const pin = await cache.acquire(uriOf(1));

      expect(await readFile(pin.path)).toEqual(DATA);
      expect(fetcher.calls).toBe(1);
      const row = await index.find(uriOf(1));
      expect(row?.id).not.toBe('00000000-0000-4000-8000-000000000001');
      expect(row?.state).toBe('ready');
    });

    it('rejects an invalid URI', async () => {
      await expect(cache.acquire('fedimmich://b.example/nope/original.jpg')).rejects.toThrow('Invalid remote URI');
    });
  });

  describe('eviction', () => {
    it('removes the oldest files first, down to the cap, and leaves pins readable', async () => {
      cache = newCache({ maxBytes: 20 });

      const [oldest, ...rest] = await fill(3);

      await vi.waitFor(async () => expect(await index.find(uriOf(1))).toBeUndefined());
      await vi.waitFor(async () => expect(await listFiles(join(cacheDir, 'files'))).toHaveLength(2));
      await expect(index.find(uriOf(2))).resolves.toBeDefined();
      await expect(index.find(uriOf(3))).resolves.toBeDefined();
      expect(await readFile(oldest.path)).toEqual(DATA);
      expect(rest).toHaveLength(2);
    });

    it('removes pins and temp files over 24 hours old and keeps younger ones', async () => {
      const oldTmp = join(cacheDir, 'tmp', `${time - 25 * HOUR}-leftover`);
      const youngTmp = join(cacheDir, 'tmp', `${time + 24 * HOUR}-leftover`);
      await mkdir(join(cacheDir, 'tmp'), { recursive: true });
      await Promise.all([writeFile(oldTmp, 'x'), writeFile(youngTmp, 'x')]);
      const stale = await cache.acquire(uriOf(1));

      time += 25 * HOUR;
      await place(2);
      const fresh = await cache.acquire(uriOf(2));

      await vi.waitFor(async () => expect(await listFiles(join(cacheDir, 'pins'))).toEqual([fresh.path]));
      expect(await listFiles(join(cacheDir, 'tmp'))).toEqual([youngTmp]);
      expect(stale.path).not.toBe(fresh.path);
    });

    it('does not fail the read when eviction fails', async () => {
      const broken: RemoteContentCacheIndex = {
        find: (uri) => index.find(uri),
        claim: (id, uri) => index.claim(id, uri),
        markReady: (uri, id, size) => index.markReady(uri, id, size),
        remove: (id) => index.remove(id),
        removeByUri: (uri) => index.removeByUri(uri),
        evictOldest: () => Promise.reject(new Error('database gone')),
      };
      cache = newCache({ index: broken });

      const pin = await cache.acquire(uriOf(1));

      expect(await readFile(pin.path)).toEqual(DATA);
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('database gone')));
    });
  });
});
