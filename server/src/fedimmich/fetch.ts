import { Readable } from 'node:stream';

/** Byte positions, inclusive at both ends, as in an HTTP Range header. */
export type ByteRange = { start: number; end?: number };

export type RemoteFile = {
  stream: Readable;
  /** Bytes the stream will yield. */
  length: number;
  /** Size of the whole file; equals `length` when no range was asked for. */
  totalLength: number;
};

/**
Fetches a remote file's bytes.

- A missing file rejects with an error whose `code` is `'ENOENT'`.
- A range starting at or past the end of the file rejects with a `RangeError`;
  an `end` past the end is clamped.
*/
export interface RemoteFetcher {
  fetch(uri: string, range?: ByteRange): Promise<RemoteFile>;
}

/** Stands in when no peer is configured: every file is missing. */
export class NoPeerFetcher implements RemoteFetcher {
  fetch(uri: string): Promise<RemoteFile> {
    return Promise.reject(Object.assign(new Error(`No peer is configured to serve ${uri}`), { code: 'ENOENT' }));
  }
}
