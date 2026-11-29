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

- `uri` is a `fedimmich://` string. An invalid one rejects with `InvalidRemoteUriError`.
- A file the peer does not have rejects with an error whose `code` is `'ENOENT'`.
  The promise rejects; the error is not delivered later through the stream.
- A range starting at or past the end of the file rejects with a `RangeError`.
  An `end` past the end of the file is clamped.
- Any other failure rejects with whatever error occurred.
*/
export interface RemoteFetcher {
  fetch(uri: string, range?: ByteRange): Promise<RemoteFile>;
}
