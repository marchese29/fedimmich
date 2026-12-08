import { Readable } from 'node:stream';

export type RemoteFile = {
  stream: Readable;
  /** Bytes the stream will yield. */
  length: number;
};

/** Fetches a remote file's bytes. A missing file rejects with an error whose `code` is `'ENOENT'`. */
export interface RemoteFetcher {
  fetch(uri: string): Promise<RemoteFile>;
}

/** Stands in when no peer is configured: every file is missing. */
export class NoPeerFetcher implements RemoteFetcher {
  fetch(uri: string): Promise<RemoteFile> {
    return Promise.reject(Object.assign(new Error(`No peer is configured to serve ${uri}`), { code: 'ENOENT' }));
  }
}
