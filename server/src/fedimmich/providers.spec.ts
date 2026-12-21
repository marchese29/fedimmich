import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { NoPeerFetcher, RemoteFetcher } from 'src/fedimmich/fetch.js';
import { GuardedAssetService } from 'src/fedimmich/guarded-asset.service.js';
import { createFetcher, fedimmichProviders } from 'src/fedimmich/providers.js';
import { RoutedActivityService } from 'src/fedimmich/routed-activity.service.js';
import { RoutedAlbumService } from 'src/fedimmich/routed-album.service.js';
import { ActivityService } from 'src/services/activity.service.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { getMethodNames } from 'src/utils/misc.js';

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

describe('fedimmichProviders', () => {
  it("replaces Immich's AlbumService with the routed one, which has the album write router", async () => {
    const override = fedimmichProviders.find((provider) => 'provide' in provider && provider.provide === AlbumService)!;
    const albumWriteRouter = {};
    const moduleRef = await Test.createTestingModule({
      providers: [AlbumService, override, { provide: AlbumWriteRouter, useValue: albumWriteRouter }],
    })
      .useMocker(() => ({ setContext: () => {} }))
      .compile();

    const service = moduleRef.get(AlbumService);

    expect(service).toBeInstanceOf(RoutedAlbumService);
    expect(service).toMatchObject({ albumWriteRouter });
  });
});

describe('fedimmichProviders activity service', () => {
  it("replaces Immich's ActivityService with the routed one, which has the album write router", async () => {
    const override = fedimmichProviders.find(
      (provider) => 'provide' in provider && provider.provide === ActivityService,
    )!;
    const albumWriteRouter = {};
    const moduleRef = await Test.createTestingModule({
      providers: [ActivityService, override, { provide: AlbumWriteRouter, useValue: albumWriteRouter }],
    })
      .useMocker(() => ({ setContext: () => {} }))
      .compile();

    const service = moduleRef.get(ActivityService);

    expect(service).toBeInstanceOf(RoutedActivityService);
    expect(service).toMatchObject({ albumWriteRouter });
  });
});

describe('fedimmichProviders asset service', () => {
  it("replaces Immich's AssetService with the guarded one, whose job handlers Immich can find", async () => {
    const override = fedimmichProviders.find((provider) => 'provide' in provider && provider.provide === AssetService)!;
    const moduleRef = await Test.createTestingModule({ providers: [AssetService, override] })
      .useMocker(() => ({ setContext: () => {} }))
      .compile();

    const service = moduleRef.get(AssetService);

    expect(service).toBeInstanceOf(GuardedAssetService);
    expect(getMethodNames(service)).toEqual(
      expect.arrayContaining(['handleAssetDeletionCheck', 'handleAssetDeletion']),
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
