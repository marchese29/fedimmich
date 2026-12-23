import { registerSchemas } from '@immich/nestjs-standard-schema';
import { INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { excludePaths } from 'src/constants.js';
import { AssetFileType, AssetOrder, AssetType, ChecksumAlgorithm } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { GRANT_HEADER, keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantHolder } from 'src/fedimmich/grant-holder.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GRANT_LIFETIME_MS, verifyGrant } from 'src/fedimmich/grant.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { MemoryRemoteContentCacheIndex } from 'src/fedimmich/memory-remote-content-cache-index.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { InstanceNotTrustedError, NoGrantByPeerError, PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerFetcher } from 'src/fedimmich/peer-fetcher.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncLine } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { buildRemoteUri } from 'src/fedimmich/uri.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { GlobalValidationPipe } from 'src/middleware/global-validation.pipe.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, newNoHoldWaker, upsertRemoteAlbum, upsertRemoteAsset } from 'test/utils.js';

const readLines = async (response: Response) => {
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as PeerSyncLine);
};

const BYTES = 'original bytes';
const sha1 = (value: string) => createHash('sha1').update(value).digest();

describe('federation loopback', () => {
  let db: Kysely<any>;
  let app: INestApplication;
  let name: string;
  let client: PeerClient;

  const post = async (path: string, payload: unknown) => {
    const url = `http://${name}/api/federation/v1/${path}`;
    const body = JSON.stringify(payload);
    const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
    const headers = await signRequest({ method: 'POST', url, body: Buffer.from(body) }, { name, privateKey });
    return fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body });
  };

  const sync = (cursors: unknown[]) => post('sync', { cursors });

  const newAlbum = async (owner?: string) => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner ?? user.id });
    return { ctx, album, ownerId: owner ?? user.id };
  };

  const inTrx = <T>(fn: (trx: Kysely<DB>) => Promise<T>) => (db as Kysely<DB>).transaction().execute(fn);
  const uri = (assetId: string, file: string) => buildRemoteUri({ kind: 'asset', peer: name, assetId, file });
  const avatarUri = (userId: string) => buildRemoteUri({ kind: 'avatar', peer: name, userId, file: '1700000000.png' });
  const avatarRequest = async (userId: string) => {
    const url = `http://${name}/api/federation/v1/users/${userId}/avatar`;
    const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
    return fetch(url, { headers: await signRequest({ method: 'GET', url }, { name, privateKey }) });
  };

  /** The album as this instance holds it, from its home `name`. */
  const copyAlbum = (ownerId: string, remoteId: string) =>
    inTrx((trx) =>
      upsertRemoteAlbum(trx, name, {
        remoteId,
        ownerId,
        albumName: 'Copy',
        description: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      }),
    );

  /** The asset as this instance holds it, from its origin `name`. */
  const copyAsset = async (
    ownerId: string,
    remoteId: string,
    {
      file = 'original.jpg',
      checksum = sha1(BYTES),
      type = AssetType.Image,
      livePhotoVideoId = null as string | null,
    } = {},
  ) => {
    const { localId } = await inTrx((trx) =>
      upsertRemoteAsset(trx, {
        instance: name,
        remoteId,
        row: {
          ownerId,
          type,
          originalPath: uri(remoteId, file),
          originalFileName: file,
          checksum,
          checksumAlgorithm: ChecksumAlgorithm.sha1File,
          fileCreatedAt: new Date(),
          fileModifiedAt: new Date(),
          localDateTime: new Date(),
          livePhotoVideoId,
        },
        exif: null,
        files: [],
        edits: [],
      }),
    );
    return localId;
  };

  const askForGrant = (album: string) => client.forInstance(name).grant(album, name);

  beforeAll(async () => {
    db = await getKyselyDB();
    const instanceKeys = new InstanceKeyRepository(db);
    const controllers = [FederationController, KeyDocumentController];
    registerSchemas({ controllers });
    const moduleRef = await Test.createTestingModule({
      controllers,
      providers: [
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_PIPE, useClass: GlobalValidationPipe },
        { provide: LoggingRepository, useValue: LoggingRepository.create() },
        { provide: ClsService, useValue: { getId: vi.fn() } },
        { provide: AuthService, useValue: { authenticate: vi.fn(), requireSetupAvailable: vi.fn() } },
        { provide: InstanceKeyRepository, useValue: instanceKeys },
        { provide: PeerKeyRepository, useValue: new PeerKeyRepository(db) },
        { provide: PeerSyncRepository, useValue: new PeerSyncRepository(db) },
        { provide: PeerSyncWaker, useValue: newNoHoldWaker() },
        {
          provide: PeerAssetFileService,
          useValue: new PeerAssetFileService(
            db,
            new RemoteAlbumRepository(),
            new AlbumAssetRepository(db),
            new AssetFileRepository(db),
            LoggingRepository.create(),
          ),
        },
        {
          provide: PeerAvatarService,
          useValue: new PeerAvatarService(
            new UserRepository(db),
            new ShadowUserRepository(db),
            LoggingRepository.create(),
          ),
        },
        { provide: PeerWriteService, useValue: {} },
        { provide: PeerActivityService, useValue: {} },
        PeerSyncService,
        GrantService,
        FederationGuard,
        GrantGuard,
        PeerClient,
      ],
    }).compile();

    app = moduleRef.createNestApplication({
      routeConflictPolicy: { duplicate: 'error' },
      routeResolutionStrategy: 'specificity',
    });
    app.use(json({ limit: '10mb', verify: keepFederationRawBody }));
    app.setGlobalPrefix('api', { exclude: excludePaths });
    await app.listen(0, '127.0.0.1');

    name = `127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    client = app.get(PeerClient);
  });

  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', name);
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', name);
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
  });

  it('says hello to itself and stores its own key as a peer key', async () => {
    await expect(client.forInstance(name).hello()).resolves.toEqual({ name, peer: name });

    const { rows } = await sql<{ instance: string }>`SELECT instance FROM "fedimmich_peer_key"`.execute(db);
    expect(rows).toEqual([{ instance: name }]);
  });

  it('answers a peer with its trusted-instance list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},b.example`);

    await expect(client.forInstance(name).trustedInstances()).resolves.toEqual({ instances: [name, 'b.example'] });
  });

  it('echoes a POST body', async () => {
    const body = { greeting: 'hi', list: [1, 2] };

    const response = await post('hello', body);

    await expect(response.json()).resolves.toEqual({ name, peer: name, echo: body });
  });

  describe('sync', () => {
    it('reads its own stream, and resumes from the latest acks', async () => {
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: owner } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      const member = await insertShadowUser(db, { instance: name, name: 'Member' });
      await ctx.newAlbumUser({ albumId: album.id, userId: member });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

      const response = await sync([]);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/jsonlines+json');
      const first = await readLines(response);
      expect(first.at(-1)?.type).toBe('complete');
      expect(first).toContainEqual(
        expect.objectContaining({ type: 'album', data: expect.objectContaining({ id: album.id }) }),
      );
      expect(first).toContainEqual(
        expect.objectContaining({
          type: 'member',
          data: expect.objectContaining({ albumId: album.id, instance: name }),
        }),
      );

      const latest = new Map(first.filter((line) => line.ack).map((line) => [line.ack!.split('|', 1)[0], line.ack!]));
      const second = await sync(latest.values().toArray());
      expect(await readLines(second)).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
    });

    it('refuses a malformed cursor', async () => {
      const response = await sync(['user|nope|']);

      expect(response.status).toBe(400);
    });
  });

  describe('grants', () => {
    it('issues a grant that verifies to an instance with a member', async () => {
      const { ctx, album } = await newAlbum();
      await ctx.newAlbumUser({ albumId: album.id, userId: await insertShadowUser(db, { instance: name, name: 'M' }) });

      const before = Date.now();
      const { grant, expiresAt } = await askForGrant(album.id);

      const { publicKey } = await app.get(InstanceKeyRepository).getOrCreate();
      const verified = await verifyGrant(grant, publicKey, { issuer: name, audience: name });
      expect(verified).toMatchObject({ holder: name, album: album.id });
      expect(verified.expiresAt.toISOString()).toBe(expiresAt);
      expect(verified.expiresAt.getTime() - before).toBeGreaterThan(GRANT_LIFETIME_MS - 2000);
      expect(verified.expiresAt.getTime() - before).toBeLessThanOrEqual(GRANT_LIFETIME_MS + 1000);
    });

    it('refuses an album whose only remote member is from another instance', async () => {
      const { ctx, album } = await newAlbum();
      await ctx.newAlbumUser({
        albumId: album.id,
        userId: await insertShadowUser(db, { instance: 'c.example', name: 'C' }),
      });

      await expect(askForGrant(album.id)).rejects.toThrow(NoGrantByPeerError);
    });

    it('refuses an unknown album', async () => {
      await expect(askForGrant(randomUUID())).rejects.toThrow(NoGrantByPeerError);
    });

    it('refuses an album owned by a shadow user', async () => {
      const owner = await insertShadowUser(db, { instance: 'c.example', name: 'Owner' });
      const { ctx, album } = await newAlbum(owner);
      await ctx.newAlbumUser({ albumId: album.id, userId: await insertShadowUser(db, { instance: name, name: 'M' }) });

      const response = await post('grants', { album: album.id, audience: name });
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ code: 'no_grant' });
    });

    it('serves its own thumbnail to the holder of a grant it issued, whole and in part', async () => {
      const { ctx, album, ownerId } = await newAlbum();
      await ctx.newAlbumUser({ albumId: album.id, userId: await insertShadowUser(db, { instance: name, name: 'M' }) });
      const dir = await mkdtemp(join(tmpdir(), 'federation-loopback-'));
      try {
        const path = join(dir, 'thumb.webp');
        await writeFile(path, 'thumbnail bytes');
        const { asset } = await ctx.newAsset({ ownerId });
        await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path });
        const { grant } = await askForGrant(album.id);

        const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
        const get = async (assetId: string, headers: Record<string, string> = {}) => {
          const url = `http://${name}/api/federation/v1/assets/${assetId}/thumbnail-1.webp`;
          const signature = await signRequest({ method: 'GET', url }, { name, privateKey });
          return fetch(url, { headers: { ...signature, [GRANT_HEADER]: grant, ...headers } });
        };

        const whole = await get(asset.id);
        expect(whole.status).toBe(200);
        expect(whole.headers.get('content-type')).toBe('image/webp');
        await expect(whole.text()).resolves.toBe('thumbnail bytes');

        const part = await get(asset.id, { Range: 'bytes=0-8' });
        expect(part.status).toBe(206);
        expect(part.headers.get('content-range')).toBe('bytes 0-8/15');
        await expect(part.text()).resolves.toBe('thumbnail');

        const other = await get(randomUUID());
        expect(other.status).toBe(404);
        await expect(other.json()).resolves.toMatchObject({ code: 'no_file' });
      } finally {
        await rm(dir, { recursive: true });
      }
    });
  });

  describe('fetcher', () => {
    const remoteAssets = new RemoteAssetRepository();
    let dir: string;
    let resolver: Resolver;
    let fetcher: PeerFetcher;

    const read = (path: string) => resolver.withLocalFile(path, (local) => readFile(local, 'utf8'));
    const fileOn = async (extension: string, content: string) => {
      const path = join(dir, `${randomUUID()}.${extension}`);
      await writeFile(path, content);
      return path;
    };

    const link = (albumId: string, localId: string) => inTrx((trx) => remoteAssets.link(trx, albumId, [localId]));

    /** A shared asset with an original and a thumbnail on disk, and its copy in a copy of the album. */
    const setup = async ({ checksum = sha1(BYTES) } = {}) => {
      const { ctx, album, ownerId } = await newAlbum();
      await ctx.newAlbumUser({ albumId: album.id, userId: await insertShadowUser(db, { instance: name, name: 'M' }) });
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: await fileOn('jpg', BYTES),
        checksum: sha1(BYTES),
      });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const thumbnail = await fileOn('webp', 'thumbnail bytes');
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnail });

      const copyOwner = await insertShadowUser(db, { instance: name, name: 'Owner' });
      const localId = await copyAsset(copyOwner, asset.id, { checksum });
      await link(await copyAlbum(copyOwner, album.id), localId);
      return { ctx, album, asset, ownerId, copyOwner, localId };
    };

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'federation-fetcher-'));
      fetcher = new PeerFetcher(
        db,
        remoteAssets,
        new GrantHolder(client, app.get(GrantService)),
        client,
        LoggingRepository.create(),
      );
      const cache = new RemoteContentCache({
        dir: join(dir, 'cache'),
        index: new MemoryRemoteContentCacheIndex(),
        fetcher,
        maxBytes: 1_000_000,
        logger: LoggingRepository.create(),
      });
      resolver = new Resolver(cache, fetcher);
    });

    afterAll(async () => {
      await rm(dir, { recursive: true });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('reads a thumbnail through the cache, and once cached asks for nothing', async () => {
      const { asset } = await setup();
      const issue = vi.spyOn(app.get(GrantService), 'issue');
      const serve = vi.spyOn(app.get(PeerAssetFileService), 'getFileForGrant');

      await expect(read(uri(asset.id, 'thumbnail-1.webp'))).resolves.toBe('thumbnail bytes');
      expect(issue).toHaveBeenCalledOnce();
      expect(serve).toHaveBeenCalledOnce();

      await expect(read(uri(asset.id, 'thumbnail-1.webp'))).resolves.toBe('thumbnail bytes');
      expect(issue).toHaveBeenCalledOnce();
      expect(serve).toHaveBeenCalledOnce();
    });

    it('serves an original that matches its checksum, cached and streamed', async () => {
      const { asset } = await setup();

      await expect(read(uri(asset.id, 'original.jpg'))).resolves.toBe(BYTES);
      const { stream, length } = await resolver.openStream(uri(asset.id, 'original.jpg'));
      expect(length).toBe(BYTES.length);
      await expect(text(stream)).resolves.toBe(BYTES);
    });

    it('refuses an original that does not match its checksum, and caches nothing', async () => {
      const { asset } = await setup({ checksum: sha1('other bytes') });
      const serve = vi.spyOn(app.get(PeerAssetFileService), 'getFileForGrant');

      await expect(read(uri(asset.id, 'original.jpg'))).rejects.toThrow('does not match its checksum');
      await expect(read(uri(asset.id, 'original.jpg'))).rejects.toThrow('does not match its checksum');
      expect(serve).toHaveBeenCalledTimes(2);
    });

    it('serves the video half of a live photo whose still is in the album', async () => {
      const { ctx, album, ownerId } = await newAlbum();
      await ctx.newAlbumUser({ albumId: album.id, userId: await insertShadowUser(db, { instance: name, name: 'M' }) });
      const { asset: video } = await ctx.newAsset({
        ownerId,
        type: AssetType.Video,
        originalPath: await fileOn('mov', BYTES),
        checksum: sha1(BYTES),
      });
      const { asset: still } = await ctx.newAsset({ ownerId, livePhotoVideoId: video.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: still.id });

      const copyOwner = await insertShadowUser(db, { instance: name, name: 'Owner' });
      const videoCopy = await copyAsset(copyOwner, video.id, { file: 'original.mov', type: AssetType.Video });
      const stillCopy = await copyAsset(copyOwner, still.id, { checksum: sha1('still'), livePhotoVideoId: videoCopy });
      await link(await copyAlbum(copyOwner, album.id), stillCopy);

      await expect(read(uri(video.id, 'original.mov'))).resolves.toBe(BYTES);
    });

    it('reports a file it cannot find as missing', async () => {
      const { asset, copyOwner } = await setup();
      const unlinked = randomUUID();
      await copyAsset(copyOwner, unlinked, { checksum: sha1('unlinked') });
      const avatar = buildRemoteUri({ kind: 'avatar', peer: name, userId: randomUUID(), file: '1.jpg' });

      for (const path of [
        uri(randomUUID(), 'original.jpg'),
        uri(unlinked, 'original.jpg'),
        avatar,
        uri(asset.id, 'preview-1.webp'),
      ]) {
        await expect(resolver.openStream(path)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

    it('tries the next album when one refuses a grant', async () => {
      const { ctx, album: first, ownerId } = await newAlbum();
      const { album: second } = await newAlbum(ownerId);
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: await fileOn('jpg', BYTES),
        checksum: sha1(BYTES),
      });
      await ctx.newAlbumAsset({ albumId: first.id, assetId: asset.id });
      await ctx.newAlbumAsset({ albumId: second.id, assetId: asset.id });

      const copyOwner = await insertShadowUser(db, { instance: name, name: 'Owner' });
      const localId = await copyAsset(copyOwner, asset.id);
      const copies = [
        { copy: await copyAlbum(copyOwner, first.id), real: first.id },
        { copy: await copyAlbum(copyOwner, second.id), real: second.id },
      ].toSorted((a, b) => a.copy.localeCompare(b.copy));
      for (const { copy } of copies) {
        await link(copy, localId);
      }

      await expect(resolver.openStream(uri(asset.id, 'original.jpg'))).rejects.toThrow(NoGrantByPeerError);

      const member = await insertShadowUser(db, { instance: name, name: 'M' });
      await ctx.newAlbumUser({ albumId: copies[1].real, userId: member });
      const issue = vi.spyOn(app.get(GrantService), 'issue');

      const { stream } = await resolver.openStream(uri(asset.id, 'original.jpg'));
      await expect(text(stream)).resolves.toBe(BYTES);
      expect(issue).toHaveBeenCalledTimes(2);
    });

    it('reads an asset held only by a local album under a grant it signs for itself', async () => {
      const { ctx, album, ownerId } = await newAlbum();
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: await fileOn('jpg', BYTES),
        checksum: sha1(BYTES),
      });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const copyOwner = await insertShadowUser(db, { instance: name, name: 'Owner' });
      const localId = await copyAsset(copyOwner, asset.id);
      await ctx.newAlbumAsset({ albumId: album.id, assetId: localId });
      const issue = vi.spyOn(app.get(GrantService), 'issue');
      const issueToSelf = vi.spyOn(app.get(GrantService), 'issueToSelf');

      const { stream } = await resolver.openStream(uri(asset.id, 'original.jpg'));

      await expect(text(stream)).resolves.toBe(BYTES);
      expect(issueToSelf).toHaveBeenCalledOnce();
      expect(issue).not.toHaveBeenCalled();
    });
  });

  describe('avatars', () => {
    let dir: string;
    let resolver: Resolver;
    const newAvatar = async (dto: Parameters<ReturnType<typeof newMediumService>['ctx']['newUser']>[0] = {}) => {
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const path = join(dir, `${randomUUID()}.png`);
      await writeFile(path, 'avatar bytes');
      const { user } = await ctx.newUser({ profileImagePath: path, ...dto });
      return user.id;
    };

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'federation-avatars-'));
      const fetcher = new PeerFetcher(
        db,
        new RemoteAssetRepository(),
        new GrantHolder(client, app.get(GrantService)),
        client,
        LoggingRepository.create(),
      );
      const cache = new RemoteContentCache({
        dir: join(dir, 'cache'),
        index: new MemoryRemoteContentCacheIndex(),
        fetcher,
        maxBytes: 1_000_000,
        logger: LoggingRepository.create(),
      });
      resolver = new Resolver(cache, fetcher);
    });

    afterAll(async () => {
      await rm(dir, { recursive: true });
    });

    it('serves a local user avatar to the instance itself', async () => {
      const response = await avatarRequest(await newAvatar());

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      await expect(response.text()).resolves.toBe('avatar bytes');
    });

    it('reads an avatar through the cache, and once cached asks for nothing', async () => {
      const userId = await newAvatar();
      const serve = vi.spyOn(app.get(PeerAvatarService), 'getAvatar');

      await expect(resolver.withLocalFile(avatarUri(userId), (path) => readFile(path, 'utf8'))).resolves.toBe(
        'avatar bytes',
      );
      await expect(resolver.withLocalFile(avatarUri(userId), (path) => readFile(path, 'utf8'))).resolves.toBe(
        'avatar bytes',
      );
      expect(serve).toHaveBeenCalledOnce();
      vi.restoreAllMocks();
    });

    it('answers no_file to every refusal', async () => {
      const shadow = await insertShadowUser(db, { instance: name, name: 'Shadow' });
      await db
        .updateTable('user')
        .set({ profileImagePath: join(dir, 'x.png') })
        .where('id', '=', shadow)
        .execute();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: noImage } = await ctx.newUser();

      for (const id of [
        'not-an-id',
        randomUUID(),
        await newAvatar({ deletedAt: new Date() }),
        shadow,
        noImage.id,
        await newAvatar({ profileImagePath: avatarUri(randomUUID()) }),
      ]) {
        const response = await avatarRequest(id);
        expect(response.status, id).toBe(404);
        await expect(response.json()).resolves.toMatchObject({ code: 'no_file' });
      }
    });
  });

  it('is refused once the instance is off its own list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '');

    await expect(client.forInstance(name).hello()).rejects.toThrow(InstanceNotTrustedError);

    const url = `http://${name}/api/federation/v1/hello`;
    const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
    const response = await fetch(url, { headers: await signRequest({ method: 'GET', url }, { name, privateKey }) });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'not_listed' });

    const avatarUrl = `http://${name}/api/federation/v1/users/${randomUUID()}/avatar`;
    const avatar = await fetch(avatarUrl, {
      headers: await signRequest({ method: 'GET', url: avatarUrl }, { name, privateKey }),
    });
    expect(avatar.status).toBe(403);
    await expect(avatar.json()).resolves.toMatchObject({ code: 'not_listed' });

    const listUrl = `http://${name}/api/federation/v1/trusted-instances`;
    const list = await fetch(listUrl, {
      headers: await signRequest({ method: 'GET', url: listUrl }, { name, privateKey }),
    });
    expect(list.status).toBe(403);
    await expect(list.json()).resolves.toMatchObject({ code: 'not_listed' });
  });
});
