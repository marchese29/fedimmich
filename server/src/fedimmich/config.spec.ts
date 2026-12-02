import { describe, expect, it } from 'vitest';
import { parseFedimmichSettings, resolveRemoteContentCacheDir } from 'src/fedimmich/config.js';

const parse = (value?: string) => parseFedimmichSettings({ FEDIMMICH_TRUSTED_INSTANCES: value }).trustedInstances;

describe(parseFedimmichSettings.name, () => {
  it('uses the defaults', () => {
    expect(parseFedimmichSettings({})).toEqual({
      remoteContentCacheDir: undefined,
      remoteContentCacheMaxBytes: 10 * 1024 ** 3,
      fakePeerDir: undefined,
      trustedInstances: [],
    });
  });

  it('reads the trusted instances', () => {
    expect(parse('b.example')).toEqual(['b.example']);
    expect(parse(' b.example , c.example:2283,,b.example ')).toEqual(['b.example', 'c.example:2283']);
    expect(parse('')).toEqual([]);
  });

  it.each(['B.example', 'b.example/path', 'b.example:0', 'b.example,bad_host'])(
    'rejects the trusted instances %s',
    (value) => {
      expect(() => parseFedimmichSettings({ FEDIMMICH_TRUSTED_INSTANCES: value })).toThrow(
        'FEDIMMICH_TRUSTED_INSTANCES',
      );
    },
  );

  it('reads each variable', () => {
    expect(
      parseFedimmichSettings({
        FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: '/data/rcc',
        FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: '0.5',
        FEDIMMICH_FAKE_PEER_DIR: '/data/peer',
      }),
    ).toEqual({
      remoteContentCacheDir: '/data/rcc',
      remoteContentCacheMaxBytes: 512 * 1024 ** 2,
      fakePeerDir: '/data/peer',
      trustedInstances: [],
    });
  });

  it.each([
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_DIR', 'relative/path'],
    ['FEDIMMICH_FAKE_PEER_DIR', 'relative/path'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '0'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '-1'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', 'lots'],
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
  const base = { remoteContentCacheMaxBytes: 1, trustedInstances: [] };

  it('defaults to a directory under the media location', () => {
    expect(resolveRemoteContentCacheDir(base, '/usr/src/app/upload')).toBe(
      '/usr/src/app/upload/fedimmich-remote-content-cache',
    );
  });

  it('prefers the configured directory', () => {
    expect(resolveRemoteContentCacheDir({ ...base, remoteContentCacheDir: '/data/rcc' }, '/media')).toBe('/data/rcc');
  });
});
