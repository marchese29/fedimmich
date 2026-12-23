import express from 'express';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { Server, createServer, request as httpRequest } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheControl } from 'src/enum.js';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { MemoryRemoteContentCacheIndex } from 'src/fedimmich/memory-remote-content-cache-index.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ImmichFileResponse, getDownloadFile, sendFile } from 'src/utils/file.js';
import { automock } from 'test/utils.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const REMOTE = `fedimmich://b.example/${ID}/thumbnail.jpg`;
const MISSING = `fedimmich://b.example/${ID}/missing.jpg`;
const DATA = Buffer.from('0123456789');
const BIG = Buffer.alloc(20 * 1024 * 1024, 'x');

const listPins = (cacheDir: string) => readdir(join(cacheDir, 'pins')).catch(() => []);
const pinsEmpty = async (cacheDir: string) => {
  const pins = await listPins(cacheDir);
  return pins.length === 0;
};

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out');
};

describe(sendFile.name, () => {
  let root: string;
  let cacheDir: string;
  let localPath: string;
  let resolver: Resolver;
  let server: Server;
  let useResolver = true;

  const serve = (path: () => string) => {
    const app = express();
    const logger = automock(LoggingRepository, { strict: false });
    app.get('/file', (req, res, next) => {
      const file = new ImmichFileResponse({
        path: path(),
        contentType: 'image/jpeg',
        cacheControl: CacheControl.None,
      });
      void sendFile(res, next, () => file, logger, useResolver ? resolver : undefined);
    });
    app.use((error: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(404).end();
    });
    return createServer(app);
  };

  let current = '';

  beforeEach(async () => {
    useResolver = true;
    root = await mkdtemp(join(tmpdir(), 'fedimmich-sendfile-'));
    cacheDir = join(root, 'cache');
    localPath = join(root, 'local.jpg');
    await writeFile(localPath, DATA);
    for (const [name, data] of [
      ['thumbnail.jpg', DATA],
      ['big.jpg', BIG],
    ] as const) {
      const file = join(root, 'peer', 'b.example', ID, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    }

    const fetcher = new DirectoryFetcher(join(root, 'peer'));
    const cache = new RemoteContentCache({
      dir: cacheDir,
      index: new MemoryRemoteContentCacheIndex(),
      fetcher,
      maxBytes: 100 * 1024 * 1024,
      logger: { warn: vi.fn() },
    });
    resolver = new Resolver(cache, fetcher);
    current = localPath;
    server = serve(() => current);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  it.each([true, false])('serves a local path as before (resolver: %s)', async (withResolver) => {
    useResolver = withResolver;

    const response = await request(server).get('/file').responseType('blob');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.body).toEqual(DATA);
  });

  it('serves a remote path', async () => {
    current = REMOTE;

    const response = await request(server).get('/file').responseType('blob');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.body).toEqual(DATA);
  });

  it('serves a range of a remote path', async () => {
    current = REMOTE;

    const response = await request(server).get('/file').set('Range', 'bytes=2-5').responseType('blob');

    expect(response.status).toBe(206);
    expect(response.body).toEqual(DATA.subarray(2, 6));
  });

  it('leaves no pin after the response', async () => {
    current = REMOTE;

    await request(server).get('/file');

    await waitFor(() => pinsEmpty(cacheDir));
  });

  it('leaves no pin when the client aborts mid-response', async () => {
    current = `fedimmich://b.example/${ID}/big.jpg`;
    const { port } = server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/file' }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
      req.on('close', resolve);
      req.on('error', reject);
      req.end();
    });

    await waitFor(() => pinsEmpty(cacheDir));
  });

  it('answers 404 when the peer does not have the file', async () => {
    current = MISSING;

    await request(server).get('/file').expect(404);
    expect(await listPins(cacheDir)).toEqual([]);
  });

  it('answers 404 for a remote path without a resolver', async () => {
    useResolver = false;
    current = REMOTE;

    await request(server).get('/file').expect(404);
  });
});

describe('getDownloadFile', () => {
  const storageTemplate = { storageTemplate: { enabled: true } };

  it('names a remote asset after its file name when the storage template is on', () => {
    const originalPath = `fedimmich://b.example/${ID}/original.jpg`;

    expect(getDownloadFile({ originalPath, originalFileName: 'IMG_0001.jpg' }, storageTemplate)).toEqual({
      path: originalPath,
      name: 'IMG_0001',
      extension: '.jpg',
    });
  });

  it('names a local asset after its path when the storage template is on', () => {
    const originalPath = '/data/library/alice/2026/beach.jpg';

    expect(getDownloadFile({ originalPath, originalFileName: 'IMG_0001.jpg' }, storageTemplate)).toMatchObject({
      name: 'beach',
    });
  });
});
