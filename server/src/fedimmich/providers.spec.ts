import { describe, expect, it } from 'vitest';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { NoPeerFetcher, RemoteFetcher } from 'src/fedimmich/fetch.js';
import { createFetcher } from 'src/fedimmich/providers.js';

const settings = { remoteContentCacheMaxBytes: 1, trustedInstances: [], allowHttp: false };
const peerFetcher: RemoteFetcher = { fetch: () => Promise.reject(new Error('unused')) };

describe(createFetcher.name, () => {
  it('reads from the fake peer directory when one is set', () => {
    expect(createFetcher({ ...settings, instanceName: 'a.example', fakePeerDir: '/peer' }, peerFetcher)).toBeInstanceOf(
      DirectoryFetcher,
    );
  });

  it('fetches from peers when the instance has a name', () => {
    expect(createFetcher({ ...settings, instanceName: 'a.example' }, peerFetcher)).toBe(peerFetcher);
  });

  it('has no peer otherwise', () => {
    expect(createFetcher(settings, peerFetcher)).toBeInstanceOf(NoPeerFetcher);
  });
});

describe(NoPeerFetcher.name, () => {
  it('rejects with ENOENT', async () => {
    await expect(new NoPeerFetcher().fetch('fedimmich://b.example/x/original.jpg')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
