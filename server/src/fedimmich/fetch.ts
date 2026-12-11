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

/** An error whose `code` is `'ENOENT'`, which is how Immich recognises a missing file. */
export const missingFile = (message: string, options?: ErrorOptions) =>
  Object.assign(new Error(message, options), { code: 'ENOENT' });

/** Stands in when no peer is configured: every file is missing. */
export class NoPeerFetcher implements RemoteFetcher {
  fetch(uri: string): Promise<RemoteFile> {
    return Promise.reject(missingFile(`No peer is configured to serve ${uri}`));
  }
}
