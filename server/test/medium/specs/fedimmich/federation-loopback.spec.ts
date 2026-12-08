import { INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { ZodValidationPipe } from 'nestjs-zod';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { excludePaths } from 'src/constants.js';
import { AssetFileType } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { GRANT_HEADER, keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GRANT_LIFETIME_MS, verifyGrant } from 'src/fedimmich/grant.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { InstanceNotTrustedError, NoGrantByPeerError, PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncLine } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, newNoHoldWaker } from 'test/utils.js';

const readLines = async (response: Response) => {
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as PeerSyncLine);
};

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

  const askForGrant = (album: string) =>
    client.call<{ grant: string; expiresAt: string }>(name, {
      method: 'POST',
      path: '/grants',
      body: { album, audience: name },
    });

  beforeAll(async () => {
    db = await getKyselyDB();
    const instanceKeys = new InstanceKeyRepository(db);
    const moduleRef = await Test.createTestingModule({
      controllers: [FederationController, KeyDocumentController],
      providers: [
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_PIPE, useClass: ZodValidationPipe },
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
    await expect(client.call(name, { method: 'GET', path: '/hello' })).resolves.toEqual({ name, peer: name });

    const { rows } = await sql<{ instance: string }>`SELECT instance FROM "fedimmich_peer_key"`.execute(db);
    expect(rows).toEqual([{ instance: name }]);
  });

  it('echoes a POST body', async () => {
    const body = { greeting: 'hi', list: [1, 2] };

    await expect(client.call(name, { method: 'POST', path: '/hello', body })).resolves.toEqual({
      name,
      peer: name,
      echo: body,
    });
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

  it('is refused once the instance is off its own list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '');

    await expect(client.call(name, { method: 'GET', path: '/hello' })).rejects.toThrow(InstanceNotTrustedError);

    const url = `http://${name}/api/federation/v1/hello`;
    const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
    const response = await fetch(url, { headers: await signRequest({ method: 'GET', url }, { name, privateKey }) });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'not_listed' });
  });
});
