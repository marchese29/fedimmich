import { Injectable, OnApplicationBootstrap, Provider } from '@nestjs/common';
import { Kysely } from 'kysely';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import { existsSync } from 'node:fs';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { AlbumInviterRepository } from 'src/fedimmich/album-inviter.repository.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { checkCacheDirectory } from 'src/fedimmich/cache-directory.js';
import { FedimmichSettings, fedimmichSettings, resolveRemoteContentCacheDir } from 'src/fedimmich/config.js';
import { createPeerSyncApplier } from 'src/fedimmich/create-peer-sync-applier.js';
import { DepartedInstanceSweep } from 'src/fedimmich/departed-instances.js';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { FederationAdminController } from 'src/fedimmich/federation-admin.controller.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { NoPeerFetcher, RemoteFetcher } from 'src/fedimmich/fetch.js';
import { GrantHolder } from 'src/fedimmich/grant-holder.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { GuardedAssetService } from 'src/fedimmich/guarded-asset.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerActor } from 'src/fedimmich/peer-actor.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { PeerFetcher } from 'src/fedimmich/peer-fetcher.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerPullLock } from 'src/fedimmich/peer-pull-lock.js';
import { PeerPullService } from 'src/fedimmich/peer-pull.service.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { PostgresRemoteContentCacheIndex } from 'src/fedimmich/postgres-remote-content-cache-index.js';
import { RemoteActivityRepository } from 'src/fedimmich/remote-activity.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { RemoteContentRepository } from 'src/fedimmich/remote-content.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { RoutedActivityService } from 'src/fedimmich/routed-activity.service.js';
import { RoutedAlbumService } from 'src/fedimmich/routed-album.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { ShareCandidatesController } from 'src/fedimmich/share-candidates.controller.js';
import { ShareCandidatesService } from 'src/fedimmich/share-candidates.service.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ActivityService } from 'src/services/activity.service.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { detectMediaLocation } from 'src/utils/storage.js';

export const createFetcher = (settings: FedimmichSettings, peerFetcher: RemoteFetcher): RemoteFetcher => {
  if (settings.fakePeerDir) {
    return new DirectoryFetcher(settings.fakePeerDir);
  }
  return settings.instanceName ? peerFetcher : new NoPeerFetcher();
};

const cacheDirectory = (configRepository: ConfigRepository) => {
  const mediaLocation = detectMediaLocation(configRepository.getEnv().storage.mediaLocation, existsSync);
  return { mediaLocation, dir: resolveRemoteContentCacheDir(fedimmichSettings(), mediaLocation) };
};

/** Fails startup, after Immich's own mount checks, if the cache directory is unusable. */
@Injectable()
export class CacheDirectoryCheck implements OnApplicationBootstrap {
  constructor(private configRepository: ConfigRepository) {}

  async onApplicationBootstrap() {
    const { dir, mediaLocation } = cacheDirectory(this.configRepository);
    await checkCacheDirectory(dir, mediaLocation);
  }
}

export const fedimmichProviders: Provider[] = [
  {
    provide: Resolver,
    inject: [KYSELY_MODULE_CONNECTION_TOKEN(), ConfigRepository, LoggingRepository, PeerFetcher],
    useFactory: (
      db: Kysely<any>,
      configRepository: ConfigRepository,
      logger: LoggingRepository,
      peerFetcher: PeerFetcher,
    ) => {
      const settings = fedimmichSettings();
      const fetcher = createFetcher(settings, peerFetcher);
      const cache = new RemoteContentCache({
        dir: cacheDirectory(configRepository).dir,
        index: new PostgresRemoteContentCacheIndex(db),
        fetcher,
        maxBytes: settings.remoteContentCacheMaxBytes,
        logger,
      });
      return new Resolver(cache, fetcher);
    },
  },
  InstanceKeyRepository,
  PeerKeyRepository,
  PeerClient,
  PeerCursorRepository,
  PeerSyncRepository,
  PeerSyncService,
  GrantService,
  GrantHolder,
  PeerFetcher,
  AlbumAssetRepository,
  AlbumInviterRepository,
  PeerAssetFileService,
  PeerAvatarService,
  PeerActor,
  PeerWriteService,
  PeerActivityService,
  AlbumWriteRouter,
  // Replaces Immich's, which comes earlier in the app's providers.
  { provide: ActivityService, useClass: RoutedActivityService },
  { provide: AlbumService, useClass: RoutedAlbumService },
  { provide: AssetService, useClass: GuardedAssetService },
  PeerSyncWaker,
  PeerUserHandlers,
  PeerAlbumHandlers,
  PeerAssetHandlers,
  PeerEffectRunner,
  {
    provide: PeerSyncApplier,
    inject: [
      KYSELY_MODULE_CONNECTION_TOKEN(),
      PeerCursorRepository,
      PeerUserHandlers,
      PeerAlbumHandlers,
      PeerAssetHandlers,
      PeerEffectRunner,
    ],
    useFactory: createPeerSyncApplier,
  },
  PeerPullLock,
  DepartedInstanceSweep,
  PeerPullService,
  FederationGuard,
  GrantGuard,
  RemoteActivityRepository,
  RemoteAlbumRepository,
  RemoteAssetRepository,
  ShadowUserRepository,
  RemoteContentRepository,
  ShareCandidatesService,
  CacheDirectoryCheck,
];

export const fedimmichControllers = [
  KeyDocumentController,
  ShareCandidatesController,
  FederationController,
  FederationAdminController,
];
