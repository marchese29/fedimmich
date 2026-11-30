import { link, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkCacheDirectory } from 'src/fedimmich/cache-directory.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link) };
});

describe(checkCacheDirectory.name, () => {
  let media: string;

  beforeEach(async () => {
    media = await mkdtemp(join(tmpdir(), 'fedimmich-media-'));
  });

  afterEach(async () => {
    await rm(media, { recursive: true, force: true });
  });

  it('creates the folders and leaves no probe behind', async () => {
    const dir = join(media, 'fedimmich-remote-content-cache');

    await checkCacheDirectory(dir, media);

    const names = await readdir(dir);
    expect(names.toSorted()).toEqual(['files', 'pins', 'tmp']);
    await expect(readdir(join(dir, 'tmp'))).resolves.toEqual([]);
    await expect(readdir(join(dir, 'pins'))).resolves.toEqual([]);
  });

  it.each(['encoded-video', 'library', 'upload', 'thumbs'])('rejects a directory inside %s', async (folder) => {
    await expect(checkCacheDirectory(join(media, folder, 'cache'), media)).rejects.toThrow(folder);
    await expect(checkCacheDirectory(join(media, folder), media)).rejects.toThrow(folder);
  });

  it('allows a sibling whose name starts like a scanned folder', async () => {
    await expect(checkCacheDirectory(join(media, 'upload-cache'), media)).resolves.toBeUndefined();
  });

  it('rejects a directory that cannot be created', async () => {
    const blocker = join(media, 'blocker');
    await writeFile(blocker, '');

    await expect(checkCacheDirectory(join(blocker, 'cache'), media)).rejects.toThrow(/Cannot create/);
  });

  it('rejects a filesystem that refuses hard links', async () => {
    vi.mocked(link).mockRejectedValueOnce(new Error('EPERM'));

    await expect(checkCacheDirectory(join(media, 'cache'), media)).rejects.toThrow(/hard links/);
  });
});
