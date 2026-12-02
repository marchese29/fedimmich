import { describe, expect, it } from 'vitest';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { NoPeerFetcher } from 'src/fedimmich/fetch.js';
import { createFetcher } from 'src/fedimmich/providers.js';

describe(createFetcher.name, () => {
  it('reads from the fake peer directory when one is set', () => {
    expect(
      createFetcher({ remoteContentCacheMaxBytes: 1, trustedInstances: [], allowHttp: false, fakePeerDir: '/peer' }),
    ).toBeInstanceOf(DirectoryFetcher);
  });

  it('has no peer otherwise', () => {
    expect(createFetcher({ remoteContentCacheMaxBytes: 1, trustedInstances: [], allowHttp: false })).toBeInstanceOf(
      NoPeerFetcher,
    );
  });
});

describe(NoPeerFetcher.name, () => {
  it('rejects with ENOENT', async () => {
    await expect(new NoPeerFetcher().fetch('fedimmich://b.example/x/original.jpg')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
