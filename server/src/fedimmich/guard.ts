import { isRemote } from 'src/fedimmich/uri.js';

export class RemotePathError extends Error {
  readonly code = 'EFEDIMMICHREMOTE';

  constructor(operation: string, path: string) {
    super(`${operation} does not support remote paths: ${path}`);
  }
}

/** Throws for a `fedimmich://` path, which has no file on this disk. */
export const assertLocal = (path: string, operation: string): void => {
  if (isRemote(path)) {
    throw new RemotePathError(operation, path);
  }
};
