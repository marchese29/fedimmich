import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RemoteFetcher } from 'src/fedimmich/fetch.js';
import type { RemoteContentCacheIndex, RemoteContentCacheRow } from 'src/fedimmich/remote-content-cache-index.js';
import { parseRemoteUri, peerDirName } from 'src/fedimmich/uri.js';

const STALE_MS = 24 * 60 * 60 * 1000;

export type CachePin = {
  path: string;
  /** Removes the pin. Safe to call more than once. */
  release(): Promise<void>;
};

export type RemoteContentCacheOptions = {
  dir: string;
  index: RemoteContentCacheIndex;
  fetcher: RemoteFetcher;
  maxBytes: number;
  logger: { warn(message: string): void };
  now?: () => number;
};

type Download = {
  source: Promise<string>;
  users: Promise<unknown>[];
};

export class RemoteContentCache {
  private downloads = new Map<string, Download>();
  private evicting = false;
  private evictAgain = false;
  private readonly now: () => number;

  constructor(private remoteContentCacheOptions: RemoteContentCacheOptions) {
    this.now = remoteContentCacheOptions.now ?? Date.now;
  }

  /** Returns a hard link to the cached file, downloading it first if needed. The file outlives eviction until released. */
  async acquire(uri: string): Promise<CachePin> {
    parseRemoteUri(uri);

    const inflight = this.downloads.get(uri);
    if (inflight) {
      return this.pinFrom(inflight, uri);
    }

    const row = await this.remoteContentCacheOptions.index.find(uri);
    if (row?.state === 'ready') {
      try {
        return await this.makePin(this.filePath(row.id, uri), uri);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        await this.remoteContentCacheOptions.index.remove(row.id);
      }
    }

    // another caller may have started the download while this one was awaiting the index
    return this.pinFrom(this.downloads.get(uri) ?? this.startDownload(uri), uri);
  }

  /** Forgets the URI and removes its file. Existing pins keep working. */
  async evict(uri: string): Promise<void> {
    parseRemoteUri(uri);
    const row = await this.remoteContentCacheOptions.index.removeByUri(uri);
    if (row?.state === 'ready') {
      await rm(this.filePath(row.id, uri), { force: true });
    }
  }

  private pinFrom(download: Download, uri: string): Promise<CachePin> {
    const pin = download.source.then((source) => this.makePin(source, uri));
    download.users.push(pin);
    return pin;
  }

  private async makePin(source: string, uri: string): Promise<CachePin> {
    const ext = extname(parseRemoteUri(uri).file);
    const path = join(this.remoteContentCacheOptions.dir, 'pins', `${this.now()}-${randomUUID()}${ext}`);
    await mkdir(dirname(path), { recursive: true });
    await link(source, path);
    return { path, release: () => rm(path, { force: true }) };
  }

  private startDownload(uri: string): Download {
    const download: Download = { source: undefined as unknown as Promise<string>, users: [] };
    download.source = this.download(uri);
    this.downloads.set(uri, download);

    const finish = async (source?: string) => {
      this.downloads.delete(uri);
      await Promise.allSettled(download.users);
      if (source) {
        await rm(source, { force: true });
      }
    };
    void download.source.then(finish).catch(() => finish());
    return download;
  }

  /** Resolves to a temporary pin of the downloaded file, for every waiter to link from. */
  private async download(uri: string): Promise<string> {
    const { index, fetcher, dir } = this.remoteContentCacheOptions;
    const id = randomUUID();
    const tmpPath = join(dir, 'tmp', `${this.now()}-${randomUUID()}`);
    let finalPath: string | undefined;
    let sourcePin: string | undefined;

    try {
      await index.claim(id, uri);
      await mkdir(dirname(tmpPath), { recursive: true });

      const file = await fetcher.fetch(uri);
      let written = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          written += chunk.length;
          callback(null, chunk);
        },
      });
      await pipeline(file.stream, counter, createWriteStream(tmpPath));
      if (written !== file.length) {
        throw new Error(`Short download of ${uri}: got ${written} of ${file.length} bytes`);
      }

      const pin = await this.makePin(tmpPath, uri);
      sourcePin = pin.path;

      finalPath = this.filePath(id, uri);
      await mkdir(dirname(finalPath), { recursive: true });
      await rename(tmpPath, finalPath);

      if (await index.markReady(uri, id, written)) {
        this.requestEviction();
      } else {
        await rm(finalPath, { force: true });
      }
      return sourcePin;
    } catch (error) {
      await Promise.all([rm(tmpPath, { force: true }), finalPath && rm(finalPath, { force: true })]);
      if (sourcePin) {
        await rm(sourcePin, { force: true });
      }
      await index.remove(id);
      throw error;
    }
  }

  private filePath(id: string, uri: string): string {
    const parts = parseRemoteUri(uri);
    const file = parts.kind === 'avatar' ? `avatar${extname(parts.file)}` : parts.file;
    return join(
      this.remoteContentCacheOptions.dir,
      'files',
      peerDirName(parts.peer),
      id.slice(0, 2),
      id.slice(2, 4),
      `${id}-${file}`,
    );
  }

  private requestEviction(): void {
    if (this.evicting) {
      this.evictAgain = true;
      return;
    }
    this.evicting = true;
    void this.runEviction();
  }

  private async runEviction(): Promise<void> {
    do {
      this.evictAgain = false;
      try {
        const rows = await this.remoteContentCacheOptions.index.evictOldest(this.remoteContentCacheOptions.maxBytes);
        await Promise.all(rows.map((row) => this.removeEvictedFile(row)));
        await Promise.all([this.sweep('pins'), this.sweep('tmp')]);
      } catch (error) {
        this.remoteContentCacheOptions.logger.warn(`Remote content cache eviction failed: ${String(error)}`);
      }
    } while (this.evictAgain);
    this.evicting = false;
  }

  private async removeEvictedFile(row: RemoteContentCacheRow): Promise<void> {
    try {
      await rm(this.filePath(row.id, row.uri), { force: true });
    } catch (error) {
      this.remoteContentCacheOptions.logger.warn(`Could not remove evicted file for ${row.uri}: ${String(error)}`);
    }
  }

  private async sweep(folder: 'pins' | 'tmp'): Promise<void> {
    const dir = join(this.remoteContentCacheOptions.dir, folder);
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const cutoff = this.now() - STALE_MS;
    await Promise.all(
      names.map(async (name) => {
        const epoch = /^(\d+)-/.exec(name)?.[1];
        if (epoch !== undefined && Number(epoch) < cutoff) {
          await rm(join(dir, name), { force: true });
        }
      }),
    );
  }
}
