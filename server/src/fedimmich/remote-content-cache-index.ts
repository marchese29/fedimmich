export type RemoteContentCacheState = 'downloading' | 'ready';

export type RemoteContentCacheRow = {
  id: string;
  uri: string;
  state: RemoteContentCacheState;
  size: number | null;
  /** Milliseconds since the download started. */
  ageMs: number;
};

export interface RemoteContentCacheIndex {
  find(uri: string): Promise<RemoteContentCacheRow | undefined>;
  /** Inserts a `downloading` row. False if the URI already has a row. */
  claim(id: string, uri: string): Promise<boolean>;
  /**
  Replaces a `downloading` row's id and restarts its age.
  False unless the row still has `seenId` and is older than `timeoutMs`.
  */
  takeOver(uri: string, seenId: string, newId: string, timeoutMs: number): Promise<boolean>;
  /** Marks the row `ready` under `id`. False unless it is still `downloading`. */
  markReady(uri: string, id: string, size: number): Promise<boolean>;
  /** Deletes the row with this id, if it is still there. */
  remove(id: string): Promise<boolean>;
  /** Deletes the URI's row, whatever its state, and returns it. */
  removeByUri(uri: string): Promise<RemoteContentCacheRow | undefined>;
  /** Deletes the oldest `ready` rows until the total is within `maxBytes`. Returns the deleted rows. */
  evictOldest(maxBytes: number): Promise<RemoteContentCacheRow[]>;
}
