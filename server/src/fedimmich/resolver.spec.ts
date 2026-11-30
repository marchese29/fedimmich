import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { MemoryRemoteContentCacheIndex } from 'src/fedimmich/memory-remote-content-cache-index.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { Resolver } from 'src/fedimmich/resolver.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const REMOTE = `fedimmich://b.example/${ID}/original.jpg`;
const DATA = Buffer.from('0123456789');

const read = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

const listFiles = async (dir: string) => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile());
};

describe(Resolver.name, () => {
  let root: string;
  let cacheDir: string;
  let localPath: string;
  let index: MemoryRemoteContentCacheIndex;
  let fetcher: DirectoryFetcher;
  let resolver: Resolver;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fedimmich-resolver-'));
    cacheDir = join(root, 'cache');
    localPath = join(root, 'local.jpg');
    await writeFile(localPath, DATA);
    const remote = join(root, 'peer', 'b.example', ID, 'original.jpg');
    await mkdir(dirname(remote), { recursive: true });
    await writeFile(remote, DATA);

    index = new MemoryRemoteContentCacheIndex();
    fetcher = new DirectoryFetcher(join(root, 'peer'));
    const cache = new RemoteContentCache({ dir: cacheDir, index, fetcher, maxBytes: 1000, logger: { warn: vi.fn() } });
    resolver = new Resolver(cache, fetcher);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe('local paths', () => {
    it('passes the path through withLocalFile', async () => {
      await expect(resolver.withLocalFile(localPath, (path) => Promise.resolve(path))).resolves.toBe(localPath);
    });

    it('returns the path from acquire, and release leaves the file alone', async () => {
      const pin = await resolver.acquire(localPath);

      expect(pin.path).toBe(localPath);
      await pin.release();
      expect(await readFile(localPath)).toEqual(DATA);
    });

    it('opens a stream with its length', async () => {
      const { stream, length } = await resolver.openStream(localPath);

      expect(length).toBe(DATA.length);
      expect(await read(stream)).toEqual(DATA);
    });

    it('does nothing on evict', async () => {
      await resolver.evict(localPath);

      expect(await readFile(localPath)).toEqual(DATA);
    });
  });

  describe('remote paths', () => {
    it('gives withLocalFile the same bytes and releases the pin on return', async () => {
      let seen: string | undefined;
      const result = await resolver.withLocalFile(REMOTE, async (path) => {
        seen = path;
        return readFile(path);
      });

      expect(result).toEqual(DATA);
      await expect(readFile(seen!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await listFiles(join(cacheDir, 'pins'))).toEqual([]);
    });

    it('releases the pin when the callback throws', async () => {
      await expect(
        resolver.withLocalFile(REMOTE, () => Promise.reject(new Error('callback failed'))),
      ).rejects.toThrow('callback failed');

      expect(await listFiles(join(cacheDir, 'pins'))).toEqual([]);
    });

    it('holds the pin from acquire until release', async () => {
      const pin = await resolver.acquire(REMOTE);

      expect(await readFile(pin.path)).toEqual(DATA);
      await resolver.evict(REMOTE);
      expect(await readFile(pin.path)).toEqual(DATA);

      await pin.release();
      await expect(readFile(pin.path)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('streams from the peer and stores nothing', async () => {
      const { stream, length } = await resolver.openStream(REMOTE);

      expect(length).toBe(DATA.length);
      expect(await read(stream)).toEqual(DATA);
      await expect(index.find(REMOTE)).resolves.toBeUndefined();
      expect(await listFiles(cacheDir)).toEqual([]);
    });

    it('removes the row and file on evict', async () => {
      const pin = await resolver.acquire(REMOTE);
      await pin.release();

      await resolver.evict(REMOTE);

      await expect(index.find(REMOTE)).resolves.toBeUndefined();
      expect(await listFiles(join(cacheDir, 'files'))).toEqual([]);
    });

    it('rejects an invalid fedimmich:// path', async () => {
      await expect(resolver.acquire('fedimmich://nope')).rejects.toThrow('Invalid remote URI');
      await expect(resolver.evict('fedimmich://nope')).rejects.toThrow('Invalid remote URI');
    });
  });
});
