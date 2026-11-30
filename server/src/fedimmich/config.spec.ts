import { describe, expect, it } from 'vitest';
import { parseFedimmichSettings, resolveRemoteContentCacheDir } from 'src/fedimmich/config.js';

describe(parseFedimmichSettings.name, () => {
  it('uses the defaults', () => {
    expect(parseFedimmichSettings({})).toEqual({
      remoteContentCacheDir: undefined,
      remoteContentCacheMaxBytes: 10 * 1024 ** 3,
      remoteContentDownloadTimeoutMs: 60_000,
    });
  });

  it('reads each variable', () => {
    expect(
      parseFedimmichSettings({
        FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: '/data/rcc',
        FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: '0.5',
        FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS: '5',
      }),
    ).toEqual({
      remoteContentCacheDir: '/data/rcc',
      remoteContentCacheMaxBytes: 512 * 1024 ** 2,
      remoteContentDownloadTimeoutMs: 5000,
    });
  });

  it.each([
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_DIR', 'relative/path'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '0'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '-1'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', 'lots'],
    ['FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS', '0'],
    ['FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS', '1.5'],
    ['FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS', 'soon'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => parseFedimmichSettings({ [name]: value })).toThrow(name);
  });

  it('names every bad variable in one error', () => {
    expect(() =>
      parseFedimmichSettings({
        FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: 'x',
        FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: '0',
      }),
    ).toThrow(/CACHE_DIR.*CACHE_MAX_SIZE_GIB/);
  });
});

describe(resolveRemoteContentCacheDir.name, () => {
  const base = { remoteContentCacheMaxBytes: 1, remoteContentDownloadTimeoutMs: 1 };

  it('defaults to a directory under the media location', () => {
    expect(resolveRemoteContentCacheDir(base, '/usr/src/app/upload')).toBe(
      '/usr/src/app/upload/fedimmich-remote-content-cache',
    );
  });

  it('prefers the configured directory', () => {
    expect(resolveRemoteContentCacheDir({ ...base, remoteContentCacheDir: '/data/rcc' }, '/media')).toBe('/data/rcc');
  });
});
