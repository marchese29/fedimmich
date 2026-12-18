import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { RemoteFetcher } from 'src/fedimmich/fetch.js';
import type { CachePin, RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { isRemote } from 'src/fedimmich/uri.js';

/** Turns an asset file path, local or `fedimmich://`, into something Immich can read. */
export class Resolver {
  constructor(
    private remoteContentCache: RemoteContentCache,
    private remoteFetcher: RemoteFetcher,
  ) {}

  /** Calls `fn` with a local path that stays valid until `fn` settles. */
  async withLocalFile<T>(path: string, fn: (localPath: string) => Promise<T>): Promise<T> {
    const pin = await this.acquire(path);
    try {
      return await fn(pin.path);
    } finally {
      await pin.release();
    }
  }

  /** Like `withLocalFile`, for a stream that outlives the call. The caller must `release`. */
  async acquire(path: string): Promise<CachePin> {
    if (isRemote(path)) {
      return this.remoteContentCache.acquire(path);
    }
    return { path, release: () => Promise.resolve() };
  }

  /** Always reads from the source: a remote file is fetched from its peer and not stored. */
  async openStream(path: string): Promise<{ stream: Readable; length: number }> {
    if (isRemote(path)) {
      const { stream, length } = await this.remoteFetcher.fetch(path);
      return { stream, length };
    }
    const { size } = await stat(path);
    return { stream: createReadStream(path), length: size };
  }

  async evict(path: string): Promise<void> {
    if (isRemote(path)) {
      await this.remoteContentCache.evict(path);
    }
  }
}
