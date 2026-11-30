import { randomUUID } from 'node:crypto';
import { link, mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

const IMMICH_FOLDERS = ['encoded-video', 'library', 'upload', 'thumbs'];

const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

/** Creates the cache's directories and proves they work, or throws an error saying what is wrong. */
export const checkCacheDirectory = async (dir: string, mediaLocation: string): Promise<void> => {
  const root = resolve(dir);
  for (const folder of IMMICH_FOLDERS) {
    if (inside(join(resolve(mediaLocation), folder), root)) {
      throw new Error(`The remote content cache directory ${dir} must not be inside Immich's ${folder} folder`);
    }
  }

  try {
    await Promise.all(['files', 'pins', 'tmp'].map((name) => mkdir(join(root, name), { recursive: true })));
  } catch (error) {
    throw new Error(`Cannot create the remote content cache directory ${dir}: ${String(error)}`, { cause: error });
  }

  const probe = join(root, 'tmp', `probe-${randomUUID()}`);
  const probeLink = join(root, 'pins', `probe-${randomUUID()}`);
  try {
    await writeFile(probe, 'probe');
  } catch (error) {
    throw new Error(`Cannot write to the remote content cache directory ${dir}: ${String(error)}`, { cause: error });
  }
  try {
    await link(probe, probeLink);
  } catch (error) {
    throw new Error(
      `The remote content cache directory ${dir} does not support hard links between tmp and pins: ${String(error)}`,
      { cause: error },
    );
  } finally {
    await Promise.all([rm(probe, { force: true }), rm(probeLink, { force: true })]);
  }
};
