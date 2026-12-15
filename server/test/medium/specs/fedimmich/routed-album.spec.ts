import { BadGatewayException, BadRequestException, INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { ZodValidationPipe } from 'nestjs-zod';
import { UUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { excludePaths } from 'src/constants.js';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RoutedAlbumService } from 'src/fedimmich/routed-album.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser } from 'test/utils.js';

/** An instance that calls itself: one album is both the real one and, as a second row, a copy of it. */
describe(RoutedAlbumService.name, () => {
  let db: Kysely<DB>;
  let app: INestApplication;
  let name: string;
  let client: PeerClient;

  const newService = () => {
    const { sut, ctx } = newMediumService(RoutedAlbumService, {
      database: db,
      real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
      mock: [LoggingRepository],
    });
    const router = new AlbumWriteRouter(
      db,
      new RemoteAlbumRepository(),
      new RemoteAssetRepository(),
      // Read at call time: the app that holds the client is built after the service.
      { forInstance: (instance: string) => client.forInstance(instance) } as PeerClient,
      LoggingRepository.create(),
    );
    Object.assign(sut, { router });
    return { sut, ctx };
  };

  /** A real album of Dan's and a copy of it, each shared with Bob, both holding one photo. */
  const setup = async ({ role = AlbumUserRole.Editor, home = name } = {}) => {
    const { sut, ctx } = newService();
    const { user: dan } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();

    const { asset: photo } = await ctx.newAsset({ ownerId: dan.id });
    const { album: real } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip' }, [photo.id]);
    const shadowBob = await insertShadowUser(db, { instance: name, remoteId: bob.id, name: 'Bob' });
    await ctx.newAlbumUser({ albumId: real.id, userId: shadowBob, role });

    const shadowDan = await insertShadowUser(db, { instance: name, name: 'Dan' });
    const copy = await db.transaction().execute((trx) =>
      new RemoteAlbumRepository().upsert(trx, home, {
        remoteId: real.id,
        ownerId: shadowDan,
        albumName: 'Trip',
        description: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      }),
    );
    await ctx.newAlbumUser({ albumId: copy, userId: bob.id, role });
    const { asset: photoCopy } = await ctx.newAsset({
      ownerId: shadowDan,
      originalPath: `fedimmich://${name}/${photo.id}/original.jpg`,
    });
    await insertRemoteAssetRow(db, photoCopy.id, name, photo.id as UUID);
    await ctx.newAlbumAsset({ albumId: copy, assetId: photoCopy.id });

    const read = (albumId: string) =>
      db
        .selectFrom('album')
        .select(['albumName', 'albumThumbnailAssetId'])
        .where('id', '=', albumId)
        .executeTakeFirstOrThrow();

    const auth = { user: bob };
    return { sut, ctx, auth, real, copy, photo, photoCopy, read };
  };

  beforeAll(async () => {
    db = await getKyselyDB();
    const { sut: albums } = newService();
    const moduleRef = await Test.createTestingModule({
      controllers: [FederationController, KeyDocumentController],
      providers: [
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        { provide: LoggingRepository, useValue: LoggingRepository.create() },
        { provide: ClsService, useValue: { getId: vi.fn() } },
        { provide: AuthService, useValue: { authenticate: vi.fn(), requireSetupAvailable: vi.fn() } },
        { provide: InstanceKeyRepository, useValue: new InstanceKeyRepository(db) },
        { provide: PeerKeyRepository, useValue: new PeerKeyRepository(db) },
        {
          provide: PeerWriteService,
          useValue: new PeerWriteService(
            db,
            new UserRepository(db),
            new ShadowUserRepository(db),
            new RemoteAlbumRepository(),
            new RemoteAssetRepository(),
            albums,
            LoggingRepository.create(),
          ),
        },
        { provide: PeerSyncService, useValue: {} },
        { provide: PeerAssetFileService, useValue: {} },
        { provide: PeerAvatarService, useValue: {} },
        { provide: GrantService, useValue: {} },
        FederationGuard,
        GrantGuard,
        PeerClient,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(json({ verify: keepFederationRawBody }));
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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', name);
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', name);
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
  });

  it('renames the real album and then the copy', async () => {
    const { sut, auth, real, copy, read } = await setup();

    await expect(sut.update(auth, copy, { albumName: 'Holiday' })).resolves.toMatchObject({ albumName: 'Holiday' });

    await expect(read(real.id)).resolves.toMatchObject({ albumName: 'Holiday' });
    await expect(read(copy)).resolves.toMatchObject({ albumName: 'Holiday' });
  });

  it("gives the home's refusal of a viewer, and changes neither", async () => {
    const { sut, auth, real, copy, read } = await setup({ role: AlbumUserRole.Viewer });

    await expect(sut.update(auth, copy, { albumName: 'Holiday' })).rejects.toThrow(
      new BadRequestException('Not found or no album.update access'),
    );

    await expect(read(real.id)).resolves.toMatchObject({ albumName: 'Trip' });
    await expect(read(copy)).resolves.toMatchObject({ albumName: 'Trip' });
  });

  it('leaves the copy alone when the home cannot be reached', async () => {
    const home = '127.0.0.1:1';
    const { sut, auth, copy, read } = await setup({ home });
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${home}`);

    await expect(sut.update(auth, copy, { albumName: 'Holiday' })).rejects.toThrow(BadGatewayException);

    await expect(read(copy)).resolves.toMatchObject({ albumName: 'Trip' });
  });

  it('calls no one for an album whose home is this instance', async () => {
    const { sut, ctx, auth, read } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: auth.user.id, albumName: 'Mine' });
    const call = vi.spyOn(client, 'forInstance');

    await sut.update(auth, album.id, { albumName: 'Holiday' });

    expect(call).not.toHaveBeenCalled();
    await expect(read(album.id)).resolves.toMatchObject({ albumName: 'Holiday' });
  });

  it("sends a cover as the asset's instance and ID there", async () => {
    const { sut, auth, real, copy, photo, photoCopy, read } = await setup();

    await sut.update(auth, copy, { albumThumbnailAssetId: photoCopy.id });

    await expect(read(real.id)).resolves.toMatchObject({ albumThumbnailAssetId: photo.id });
    await expect(read(copy)).resolves.toMatchObject({ albumThumbnailAssetId: photoCopy.id });
  });

  it('sends a local asset as its own ID on this instance', async () => {
    const { sut, ctx, auth, copy } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
    const updateAlbum = vi.fn().mockRejectedValue(new Error('stop'));
    vi.spyOn(client, 'forInstance').mockReturnValue({ updateAlbum } as never);

    await expect(sut.update(auth, copy, { albumThumbnailAssetId: asset.id })).rejects.toThrow('stop');

    expect(updateAlbum).toHaveBeenCalledWith(expect.any(String), {
      userId: auth.user.id,
      thumbnailAssetId: asset.id,
      thumbnailAssetInstance: name,
    });
  });
});
