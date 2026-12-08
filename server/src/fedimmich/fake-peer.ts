import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { RemoteFetcher, RemoteFile } from 'src/fedimmich/fetch.js';
import { parseRemoteUri, peerDirName } from 'src/fedimmich/uri.js';

/**
A fake peer that serves files from a directory, laid out like the URIs:

fedimmich://b.example:2283/<assetId>/original.jpg      -> <root>/b.example_2283/<assetId>/original.jpg
fedimmich://b.example/user/<userId>/1764371000000.jpg  -> <root>/b.example/user/<userId>/1764371000000.jpg
*/
export class DirectoryFetcher implements RemoteFetcher {
  constructor(private root: string) {}

  async fetch(uri: string): Promise<RemoteFile> {
    // parsing first is what makes the path safe
    const parts = parseRemoteUri(uri);
    const path =
      parts.kind === 'asset'
        ? join(this.root, peerDirName(parts.peer), parts.assetId, parts.file)
        : join(this.root, peerDirName(parts.peer), 'user', parts.userId, parts.file);

    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      return { stream: handle.createReadStream(), length: size };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}
