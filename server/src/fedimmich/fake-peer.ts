import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ByteRange, RemoteFetcher, RemoteFile } from 'src/fedimmich/fetch.js';
import { parseRemoteUri, peerDirName } from 'src/fedimmich/uri.js';

/**
A fake peer backed by a directory, for tests and the phase 1 demo. The
directory stands in for another server's files; it is not the cache.

fedimmich://b.example:2283/<assetId>/original.jpg      -> <root>/b.example_2283/<assetId>/original.jpg
fedimmich://b.example/user/<userId>/1764371000000.jpg  -> <root>/b.example/user/<userId>/1764371000000.jpg
*/
export class DirectoryFetcher implements RemoteFetcher {
  constructor(private root: string) {}

  async fetch(uri: string, range?: ByteRange): Promise<RemoteFile> {
    // parsing first is what makes the path safe
    const parts = parseRemoteUri(uri);
    const path =
      parts.kind === 'asset'
        ? join(this.root, peerDirName(parts.peer), parts.assetId, parts.file)
        : join(this.root, peerDirName(parts.peer), 'user', parts.userId, parts.file);

    // opening first makes a missing file reject with Node's own ENOENT error
    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      if (!range) {
        return { stream: handle.createReadStream(), length: size, totalLength: size };
      }
      const { start } = range;
      if (start >= size) {
        throw new RangeError(`Range start ${start} is at or past the end of the file (${size} bytes)`);
      }
      const end = Math.min(range.end ?? size - 1, size - 1);
      return { stream: handle.createReadStream({ start, end }), length: end - start + 1, totalLength: size };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}
