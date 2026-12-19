import { describe, expect, it } from 'vitest';
import {
  fedimmichSettings,
  instanceOrigin,
  isThisInstance,
  resolveRemoteContentCacheDir,
  thisInstanceName,
} from 'src/fedimmich/config.js';

const parse = (value?: string) => fedimmichSettings({ FEDIMMICH_TRUSTED_INSTANCES: value }).trustedInstances;

describe(fedimmichSettings.name, () => {
  it('uses the defaults', () => {
    expect(fedimmichSettings({})).toEqual({
      remoteContentCacheDir: undefined,
      remoteContentCacheMaxBytes: 10 * 1024 ** 3,
      fakePeerDir: undefined,
      trustedInstances: [],
      instanceName: undefined,
      allowHttp: false,
    });
  });

  it('parses again only when a variable changes', () => {
    const first = fedimmichSettings({ FEDIMMICH_INSTANCE_NAME: 'a.example', OTHER: '1' });
    expect(fedimmichSettings({ FEDIMMICH_INSTANCE_NAME: 'a.example', OTHER: '2' })).toBe(first);
    expect(fedimmichSettings({ FEDIMMICH_INSTANCE_NAME: 'b.example' }).instanceName).toBe('b.example');
  });

  it('reads the instance name and HTTP switch', () => {
    expect(
      fedimmichSettings({ FEDIMMICH_INSTANCE_NAME: 'a.example:2283', FEDIMMICH_ALLOW_HTTP: 'true' }),
    ).toMatchObject({ instanceName: 'a.example:2283', allowHttp: true });
    expect(fedimmichSettings({ FEDIMMICH_ALLOW_HTTP: 'false' }).allowHttp).toBe(false);
  });

  it('reads the trusted instances', () => {
    expect(parse('b.example')).toEqual(['b.example']);
    expect(parse(' b.example , c.example:2283,,b.example ')).toEqual(['b.example', 'c.example:2283']);
    expect(parse('')).toEqual([]);
  });

  it.each(['B.example', 'b.example/path', 'b.example:0', 'b.example,bad_host'])(
    'rejects the trusted instances %s',
    (value) => {
      expect(() => fedimmichSettings({ FEDIMMICH_TRUSTED_INSTANCES: value })).toThrow('FEDIMMICH_TRUSTED_INSTANCES');
    },
  );

  it('reads each variable', () => {
    expect(
      fedimmichSettings({
        FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: '/data/rcc',
        FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: '0.5',
        FEDIMMICH_FAKE_PEER_DIR: '/data/peer',
      }),
    ).toEqual({
      remoteContentCacheDir: '/data/rcc',
      remoteContentCacheMaxBytes: 512 * 1024 ** 2,
      fakePeerDir: '/data/peer',
      trustedInstances: [],
      instanceName: undefined,
      allowHttp: false,
    });
  });

  it.each([
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_DIR', 'relative/path'],
    ['FEDIMMICH_FAKE_PEER_DIR', 'relative/path'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '0'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', '-1'],
    ['FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB', 'lots'],
    ['FEDIMMICH_INSTANCE_NAME', 'A.example'],
    ['FEDIMMICH_INSTANCE_NAME', 'https://a.example'],
    ['FEDIMMICH_INSTANCE_NAME', ''],
    ['FEDIMMICH_ALLOW_HTTP', 'yes'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => fedimmichSettings({ [name]: value })).toThrow(name);
  });

  it('names every bad variable in one error', () => {
    expect(() =>
      fedimmichSettings({
        FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: 'x',
        FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: '0',
      }),
    ).toThrow(/CACHE_DIR.*CACHE_MAX_SIZE_GIB/);
  });
});

describe(resolveRemoteContentCacheDir.name, () => {
  const base = { remoteContentCacheMaxBytes: 1, trustedInstances: [], allowHttp: false };

  it('defaults to a directory under the media location', () => {
    expect(resolveRemoteContentCacheDir(base, '/usr/src/app/upload')).toBe(
      '/usr/src/app/upload/fedimmich-remote-content-cache',
    );
  });

  it('prefers the configured directory', () => {
    expect(resolveRemoteContentCacheDir({ ...base, remoteContentCacheDir: '/data/rcc' }, '/media')).toBe('/data/rcc');
  });
});

describe(instanceOrigin.name, () => {
  const base = { remoteContentCacheMaxBytes: 1, trustedInstances: [], allowHttp: false };

  it('uses HTTPS by default and HTTP when allowed', () => {
    expect(instanceOrigin(base, 'b.example:2283')).toBe('https://b.example:2283');
    expect(instanceOrigin({ ...base, allowHttp: true }, 'b.example')).toBe('http://b.example');
  });
});

describe(isThisInstance.name, () => {
  it('matches only the configured name', () => {
    const env = { FEDIMMICH_INSTANCE_NAME: 'a.example:2283' };
    expect(isThisInstance('a.example:2283', env)).toBe(true);
    expect(isThisInstance('a.example', env)).toBe(false);
    expect(isThisInstance('b.example', env)).toBe(false);
  });

  it('matches nothing when the name is unset', () => {
    expect(isThisInstance('a.example', {})).toBe(false);
  });
});

describe(thisInstanceName.name, () => {
  it('returns the configured name', () => {
    expect(thisInstanceName({ FEDIMMICH_INSTANCE_NAME: 'a.example' })).toBe('a.example');
  });

  it('throws when the name is unset', () => {
    expect(() => thisInstanceName({})).toThrow('This instance has no name');
  });
});
