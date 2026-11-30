import type {
  RemoteContentCacheIndex,
  RemoteContentCacheRow,
  RemoteContentCacheState,
} from 'src/fedimmich/remote-content-cache-index.js';

type Entry = { id: string; uri: string; state: RemoteContentCacheState; size: number | null; startedAt: number };

export class MemoryRemoteContentCacheIndex implements RemoteContentCacheIndex {
  private entries = new Map<string, Entry>();

  constructor(private now: () => number = Date.now) {}

  private toRow({ startedAt, ...entry }: Entry): RemoteContentCacheRow {
    return { ...entry, ageMs: this.now() - startedAt };
  }

  find(uri: string) {
    const entry = this.entries.get(uri);
    return Promise.resolve(entry && this.toRow(entry));
  }

  claim(id: string, uri: string) {
    if (this.entries.has(uri)) {
      return Promise.resolve(false);
    }
    this.entries.set(uri, { id, uri, state: 'downloading', size: null, startedAt: this.now() });
    return Promise.resolve(true);
  }

  takeOver(uri: string, seenId: string, newId: string, timeoutMs: number) {
    const entry = this.entries.get(uri);
    if (entry?.state !== 'downloading' || entry.id !== seenId || this.now() - entry.startedAt <= timeoutMs) {
      return Promise.resolve(false);
    }
    entry.id = newId;
    entry.startedAt = this.now();
    return Promise.resolve(true);
  }

  markReady(uri: string, id: string, size: number) {
    const entry = this.entries.get(uri);
    if (entry?.state !== 'downloading') {
      return Promise.resolve(false);
    }
    entry.id = id;
    entry.state = 'ready';
    entry.size = size;
    return Promise.resolve(true);
  }

  remove(id: string) {
    for (const [uri, entry] of this.entries) {
      if (entry.id === id) {
        this.entries.delete(uri);
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  removeByUri(uri: string) {
    const entry = this.entries.get(uri);
    this.entries.delete(uri);
    return Promise.resolve(entry && this.toRow(entry));
  }

  evictOldest(maxBytes: number) {
    const ready = this.entries
      .values()
      .filter((entry) => entry.state === 'ready')
      .toArray();
    let excess = ready.reduce((sum, entry) => sum + (entry.size ?? 0), 0) - maxBytes;

    const evicted: RemoteContentCacheRow[] = [];
    for (const entry of ready.sort((a, b) => a.startedAt - b.startedAt)) {
      if (excess <= 0) {
        break;
      }
      excess -= entry.size ?? 0;
      this.entries.delete(entry.uri);
      evicted.push(this.toRow(entry));
    }
    return Promise.resolve(evicted);
  }
}
