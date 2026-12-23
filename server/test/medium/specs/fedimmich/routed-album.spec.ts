import { registerSchemas } from '@immich/nestjs-standard-schema';
import { BadGatewayException, BadRequestException, INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { UUID, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { excludePaths } from 'src/constants.js';
import { AlbumUserRole, AssetOrder, AssetType, AssetVisibility } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { AlbumInviterRepository } from 'src/fedimmich/album-inviter.repository.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerActor } from 'src/fedimmich/peer-actor.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient, WriteRefusedByPeerError } from 'src/fedimmich/peer-client.js';
import { NullPeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerAssetSync } from 'src/fedimmich/peer-sync-asset.js';
import { Tables } from 'src/fedimmich/peer-sync-base.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RoutedAlbumService } from 'src/fedimmich/routed-album.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { GlobalValidationPipe } from 'src/middleware/global-validation.pipe.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

const invitesOf = (ctx: {
  getMock: (repository: typeof EventRepository) => { emit: { mock: { calls: unknown[][] } } };
}) => ctx.getMock(EventRepository).emit.mock.calls.filter(([event]) => event === 'AlbumInvite');

/** An instance that calls itself: one album is both the real one and, as a second row, a copy of it. */
describe(RoutedAlbumService.name, () => {
  let db: Kysely<DB>;
  let app: INestApplication;
  let name: string;
  let client: PeerClient;

  const newService = () => {
    const { sut, ctx } = newMediumService(RoutedAlbumService, {
      database: db,
      real: [AccessRepository, AlbumRepository, AlbumUserRepository, AssetRepository, UserRepository],
      mock: [EventRepository, LoggingRepository, ResourceRepository],
    });
    ctx.getMock(EventRepository).emit.mockResolvedValue();
    const albumWriteRouter = new AlbumWriteRouter(
      db,
      new RemoteAlbumRepository(),
      // Read at call time: the app that holds the client is built after the service.
      { forInstance: (instance: string) => client.forInstance(instance) } as PeerClient,
      LoggingRepository.create(),
    );
    Object.assign(sut, {
      albumAssetRepository: new AlbumAssetRepository(db),
      albumInviterRepository: new AlbumInviterRepository(db),
      albumWriteRouter,
      db,
      peerSyncRepository: new PeerSyncRepository(db),
      remoteAlbumRepository: new RemoteAlbumRepository(),
      remoteAssetRepository: new RemoteAssetRepository(),
      shadowUserRepository: new ShadowUserRepository(db),
    });
    return { sut, ctx };
  };

  /** Replaces the home with one that answers `addAlbumAssets` with each answer in turn, or fails with an error. */
  const fakePeer = (...answers: ({ success: boolean; error?: string }[] | Error)[]) => {
    const addAlbumAssets = vi.fn();
    for (const answer of answers) {
      if (answer instanceof Error) {
        addAlbumAssets.mockRejectedValueOnce(answer);
      } else {
        addAlbumAssets.mockResolvedValueOnce({ results: answer });
      }
    }
    vi.spyOn(client, 'forInstance').mockReturnValue({ addAlbumAssets } as never);
    return addAlbumAssets;
  };

  /** Replaces the home with one that answers `addAlbumMembers` as given. */
  const fakeMemberPeer = (addAlbumMembers = vi.fn().mockResolvedValue(undefined)) => {
    vi.spyOn(client, 'forInstance').mockReturnValue({ addAlbumMembers } as never);
    return addAlbumMembers;
  };

  const inviterOf = async (albumId: string, userId: string) => {
    const row = await db
      .withTables<Pick<Tables, 'fedimmich_album_inviter'>>()
      .selectFrom('fedimmich_album_inviter')
      .select('inviterId')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row?.inviterId;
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
      upsertRemoteAlbum(trx, home, {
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

    const carol = await insertShadowUser(db, { instance: 'c.example', name: 'Carol' });
    await ctx.newAlbumUser({ albumId: real.id, userId: carol, role: AlbumUserRole.Viewer });
    await ctx.newAlbumUser({ albumId: copy, userId: carol, role: AlbumUserRole.Viewer });

    const assetIds = async (albumId: string) => {
      const rows = await db.selectFrom('album_asset').select('assetId').where('albumId', '=', albumId).execute();
      return rows.map(({ assetId }) => assetId);
    };
    const roles = async (albumId: string) => {
      const rows = await db
        .selectFrom('album_user')
        .select(['userId', 'role'])
        .where('albumId', '=', albumId)
        .execute();
      return Object.fromEntries(rows.map(({ userId, role }) => [userId, role]));
    };
    const read = (albumId: string) =>
      db
        .selectFrom('album')
        .select(['albumName', 'albumThumbnailAssetId'])
        .where('id', '=', albumId)
        .executeTakeFirstOrThrow();

    const auth = { user: bob };
    return {
      sut,
      ctx,
      auth,
      bob,
      shadowBob,
      shadowDan,
      dan,
      real,
      copy,
      photo,
      photoCopy,
      carol,
      assetIds,
      roles,
      read,
    };
  };

  /** Bob's local albums, and the photo of another instance's user that Bob sees through the copy. */
  const setupLocal = async () => {
    const context = await setup();
    const { ctx, bob, shadowDan } = context;
    const newLocalAlbum = async (assetIds: string[] = [], member?: string) => {
      const { album } = await ctx.newAlbum({ ownerId: bob.id }, assetIds);
      if (member) {
        await ctx.newAlbumUser({ albumId: album.id, userId: member, role: AlbumUserRole.Editor });
      }
      return album;
    };
    const { asset: own } = await ctx.newAsset({ ownerId: bob.id });
    return { ...context, newLocalAlbum, own, remoteOwner: shadowDan };
  };

  beforeAll(async () => {
    db = await getKyselyDB();
    const { sut: albums } = newService();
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
        { provide: InstanceKeyRepository, useValue: new InstanceKeyRepository(db) },
        { provide: PeerKeyRepository, useValue: new PeerKeyRepository(db) },
        {
          provide: PeerWriteService,
          useValue: new PeerWriteService(
            db,
            new PeerActor(db, new ShadowUserRepository(db), new RemoteAlbumRepository(), LoggingRepository.create()),
            new ShadowUserRepository(db),
            new RemoteAssetRepository(),
            albums,
            new AccessRepository(db),
            new PeerAssetHandlers(
              new RemoteAlbumRepository(),
              new RemoteAssetRepository(),
              new ShadowUserRepository(db),
              LoggingRepository.create(),
            ),
            new NullPeerEffectRunner(),
          ),
        },
        { provide: PeerActivityService, useValue: {} },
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

  it('calls no one for a cover that names no asset, and refuses it', async () => {
    const { sut, auth, copy, read } = await setup();
    const call = vi.spyOn(client, 'forInstance');

    await expect(sut.update(auth, copy, { albumThumbnailAssetId: randomUUID() })).rejects.toThrow(
      new BadRequestException('Invalid album thumbnail'),
    );

    expect(call).not.toHaveBeenCalled();
    await expect(read(copy)).resolves.toMatchObject({ albumThumbnailAssetId: null });
  });

  describe('removeAssets', () => {
    it('sends no ID that names no asset, and calls no one when none is left', async () => {
      const { sut, auth, copy, photoCopy } = await setup();
      const removeAlbumAssets = vi.fn().mockRejectedValue(new Error('stop'));
      const forInstance = vi.spyOn(client, 'forInstance').mockReturnValue({ removeAlbumAssets } as never);
      const unknown = randomUUID();

      await expect(sut.removeAssets(auth, copy, { ids: [unknown, photoCopy.id] })).rejects.toThrow('stop');
      expect(removeAlbumAssets).toHaveBeenCalledWith(expect.any(String), {
        userId: auth.user.id,
        assets: [{ assetId: expect.any(String), assetInstance: name }],
      });

      forInstance.mockClear();
      await expect(sut.removeAssets(auth, copy, { ids: [unknown] })).resolves.toEqual([
        { id: unknown, success: false, error: 'not_found' },
      ]);
      expect(forInstance).not.toHaveBeenCalled();
    });

    it('removes the photo from the real album and then the copy', async () => {
      const { sut, auth, real, copy, photoCopy, assetIds } = await setup();

      await expect(sut.removeAssets(auth, copy, { ids: [photoCopy.id] })).resolves.toEqual([
        { id: photoCopy.id, success: true },
      ]);

      await expect(assetIds(real.id)).resolves.toEqual([]);
      await expect(assetIds(copy)).resolves.toEqual([]);
    });

    it("gives the home's refusal of a viewer, and changes neither", async () => {
      const { sut, auth, real, copy, photoCopy, assetIds } = await setup({ role: AlbumUserRole.Viewer });

      await expect(sut.removeAssets(auth, copy, { ids: [photoCopy.id] })).rejects.toThrow(BadRequestException);

      await expect(assetIds(real.id)).resolves.toHaveLength(1);
      await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
    });

    it('leaves the copy alone when the home cannot be reached', async () => {
      const home = '127.0.0.1:1';
      const { sut, auth, copy, photoCopy, assetIds } = await setup({ home });
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${home}`);

      await expect(sut.removeAssets(auth, copy, { ids: [photoCopy.id] })).rejects.toThrow(BadGatewayException);

      await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
    });

    it('removes from the copy a photo that only the copy holds', async () => {
      const { sut, ctx, auth, copy, photoCopy, assetIds } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
      await ctx.newAlbumAsset({ albumId: copy, assetId: asset.id });

      await sut.removeAssets(auth, copy, { ids: [asset.id] });

      await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
    });

    it('calls no one for an album whose home is this instance', async () => {
      const { sut, ctx, auth } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
      const { album } = await ctx.newAlbum({ ownerId: auth.user.id }, [asset.id]);
      const call = vi.spyOn(client, 'forInstance');

      await sut.removeAssets(auth, album.id, { ids: [asset.id] });

      expect(call).not.toHaveBeenCalled();
    });

    it('sends 1000 assets to a request, and keeps what the requests before a failure removed', async () => {
      const { sut, auth, copy, photoCopy, assetIds } = await setup();
      const ids = [photoCopy.id, ...Array.from({ length: 1000 }, () => randomUUID())];
      const removeAlbumAssets = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('stop'));
      vi.spyOn(client, 'forInstance').mockReturnValue({ removeAlbumAssets } as never);
      vi.spyOn(RemoteAssetRepository.prototype, 'originsOf').mockImplementation((_db, assetIds) =>
        Promise.resolve(new Map(assetIds.map((assetId) => [assetId, { assetId, assetInstance: name }]))),
      );

      await expect(sut.removeAssets(auth, copy, { ids })).rejects.toThrow('stop');

      expect(removeAlbumAssets.mock.calls.map(([, { assets }]) => assets.length)).toEqual([1000, 1]);
      await expect(assetIds(copy)).resolves.toEqual([]);
    });
  });

  describe('adding assets', () => {
    type Setup = Awaited<ReturnType<typeof setup>>;

    /** A second album of Dan's that Bob is in, and its copy, holding a photo of Dan's that Bob sees. */
    const addSecondAlbum = async ({ ctx, dan, bob, shadowBob, shadowDan }: Setup) => {
      const { asset: photo } = await ctx.newAsset({ ownerId: dan.id });
      const { album: real } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Hike' }, [photo.id]);
      await ctx.newAlbumUser({ albumId: real.id, userId: shadowBob, role: AlbumUserRole.Editor });
      const copy = await db.transaction().execute((trx) =>
        upsertRemoteAlbum(trx, name, {
          remoteId: real.id,
          ownerId: shadowDan,
          albumName: 'Hike',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
      );
      await ctx.newAlbumUser({ albumId: copy, userId: bob.id, role: AlbumUserRole.Editor });
      const { asset: photoCopy } = await ctx.newAsset({
        ownerId: shadowDan,
        originalPath: `fedimmich://${name}/${photo.id}/original.jpg`,
      });
      await insertRemoteAssetRow(db, photoCopy.id, name, photo.id as UUID);
      await ctx.newAlbumAsset({ albumId: copy, assetId: photoCopy.id });
      return { real, copy, photo, photoCopy };
    };

    describe('over HTTP, to itself', () => {
      it('adds to the real album and then the copy a photo of Dan that Bob sees in a second album', async () => {
        const context = await setup();
        const { sut, auth, real, copy, assetIds } = context;
        const second = await addSecondAlbum(context);

        await expect(sut.addAssets(auth, copy, { ids: [second.photoCopy.id] })).resolves.toEqual([
          { id: second.photoCopy.id, success: true },
        ]);

        await expect(assetIds(real.id)).resolves.toContain(second.photo.id);
        await expect(assetIds(copy)).resolves.toContain(second.photoCopy.id);
      });

      it('refuses a viewer before sending anything to the home, and changes neither', async () => {
        const { sut, ctx, auth, bob, real, copy, photoCopy, assetIds } = await setup({ role: AlbumUserRole.Viewer });
        const { asset: own } = await ctx.newAsset({ ownerId: bob.id });
        const call = vi.spyOn(client, 'forInstance');

        await expect(sut.addAssets(auth, copy, { ids: [own.id] })).rejects.toThrow(BadRequestException);

        expect(call).not.toHaveBeenCalled();

        await expect(assetIds(real.id)).resolves.toHaveLength(1);
        await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
      });

      it('leaves the copy alone when the home cannot be reached', async () => {
        const home = '127.0.0.1:1';
        const context = await setup({ home });
        const { sut, auth, copy, photoCopy, assetIds } = context;
        const second = await addSecondAlbum(context);
        vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${home}`);

        await expect(sut.addAssets(auth, copy, { ids: [second.photoCopy.id] })).rejects.toThrow(BadGatewayException);

        await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
      });

      it('calls no one for an album whose home is this instance', async () => {
        const { sut, ctx, auth, assetIds } = await setup();
        const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
        const { album } = await ctx.newAlbum({ ownerId: auth.user.id });
        const call = vi.spyOn(client, 'forInstance');

        await expect(sut.addAssets(auth, album.id, { ids: [asset.id] })).resolves.toEqual([
          { id: asset.id, success: true },
        ]);

        expect(call).not.toHaveBeenCalled();
        await expect(assetIds(album.id)).resolves.toEqual([asset.id]);
      });
    });

    describe('with a fake peer', () => {
      it("sends Bob's own photo as an asset of this instance with its line, and a live photo's video line first", async () => {
        const { sut, ctx, auth, bob, real, copy, assetIds } = await setup();
        const { asset: video } = await ctx.newAsset({
          ownerId: bob.id,
          type: AssetType.Video,
          visibility: AssetVisibility.Hidden,
        });
        const { asset: still } = await ctx.newAsset({ ownerId: bob.id, livePhotoVideoId: video.id });
        const { asset: plain } = await ctx.newAsset({ ownerId: bob.id });
        const addAlbumAssets = fakePeer([{ success: true }, { success: true }]);

        await sut.addAssets(auth, copy, { ids: [still.id, plain.id] });

        expect(addAlbumAssets).toHaveBeenCalledTimes(1);
        const [albumId, write] = addAlbumAssets.mock.calls[0];
        expect(albumId).toBe(real.id);
        expect(write.userId).toBe(bob.id);
        expect(write.assets).toEqual([
          { assetId: still.id, assetInstance: name },
          { assetId: plain.id, assetInstance: name },
        ]);
        expect(write.lines.map((line: { id: string }) => line.id)).toEqual([video.id, still.id, plain.id]);
        await expect(assetIds(copy)).resolves.toEqual(expect.arrayContaining([still.id, plain.id]));
      });

      it("sends no line for Alice's photo, and passes on the home's refusal", async () => {
        const { sut, ctx, auth, bob, copy, assetIds, photoCopy } = await setup();
        const { user: alice } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: alice.id });
        const { album } = await ctx.newAlbum({ ownerId: alice.id }, [asset.id]);
        await ctx.newAlbumUser({ albumId: album.id, userId: bob.id });
        const addAlbumAssets = fakePeer([{ success: false, error: 'not_found' }]);

        await expect(sut.addAssets(auth, copy, { ids: [asset.id] })).resolves.toEqual([
          { id: asset.id, success: false, error: 'not_found' },
        ]);

        expect(addAlbumAssets.mock.calls[0][1]).toMatchObject({
          assets: [{ assetId: asset.id, assetInstance: name }],
          lines: [],
        });
        await expect(assetIds(copy)).resolves.toEqual([photoCopy.id]);
      });

      it('adds to the copy only what the home accepted, and reports each ID', async () => {
        const { sut, ctx, auth, bob, copy, assetIds, photoCopy } = await setup();
        const { asset: accepted } = await ctx.newAsset({ ownerId: bob.id });
        const { asset: refused } = await ctx.newAsset({ ownerId: bob.id });
        const unknown = randomUUID();
        const addAlbumAssets = fakePeer([{ success: true }, { success: false, error: 'not_found' }]);

        await expect(sut.addAssets(auth, copy, { ids: [accepted.id, refused.id, unknown] })).resolves.toEqual([
          { id: accepted.id, success: true },
          { id: refused.id, success: false, error: 'not_found' },
          { id: unknown, success: false, error: 'no_permission' },
        ]);

        expect(addAlbumAssets.mock.calls[0][1].assets).toHaveLength(2);
        await expect(assetIds(copy)).resolves.toEqual(expect.arrayContaining([photoCopy.id, accepted.id]));
        await expect(assetIds(copy)).resolves.not.toContain(refused.id);
      });

      it('refuses an own photo that no line can name, and adds it to neither', async () => {
        const { sut, ctx, auth, bob, copy, assetIds } = await setup();
        const { asset: unnamed } = await ctx.newAsset({ ownerId: bob.id, originalPath: '/upload/IMG_0042' });
        const { asset: plain } = await ctx.newAsset({ ownerId: bob.id });
        const addAlbumAssets = fakePeer([{ success: true }]);

        await expect(sut.addAssets(auth, copy, { ids: [unnamed.id, plain.id] })).resolves.toEqual([
          { id: unnamed.id, success: false, error: 'not_found' },
          { id: plain.id, success: true },
        ]);

        expect(addAlbumAssets.mock.calls[0][1].assets).toEqual([{ assetId: plain.id, assetInstance: name }]);
        await expect(assetIds(copy)).resolves.not.toContain(unnamed.id);
      });

      it('reports success for an accepted photo that is already in the copy', async () => {
        const { sut, auth, copy, photoCopy } = await setup();
        fakePeer([{ success: true }]);

        await expect(sut.addAssets(auth, copy, { ids: [photoCopy.id] })).resolves.toEqual([
          { id: photoCopy.id, success: true },
        ]);
      });

      it('refuses an answer for a different number of assets', async () => {
        const { sut, ctx, auth, bob, copy } = await setup();
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        fakePeer([]);

        await expect(sut.addAssets(auth, copy, { ids: [asset.id] })).rejects.toThrow(BadGatewayException);
      });

      it('sends 250 to a request, and keeps what the requests before a failure added', async () => {
        const { sut, ctx, auth, bob, copy, assetIds } = await setup();
        const assets: { id: string }[] = [];
        for (let i = 0; i < 251; i++) {
          const { asset } = await ctx.newAsset({ ownerId: bob.id });
          assets.push(asset);
        }
        const addAlbumAssets = fakePeer(
          Array.from({ length: 250 }, () => ({ success: true })),
          new Error('stop'),
        );

        await expect(sut.addAssets(auth, copy, { ids: assets.map(({ id }) => id) })).rejects.toThrow('stop');

        expect(addAlbumAssets.mock.calls.map(([, { assets }]) => assets.length)).toEqual([250, 1]);
        const added = await assetIds(copy);
        expect(added).toHaveLength(251);
        expect(added).not.toContain(assets[250].id);
      });

      it('adds to the remote album and the local album a photo that both are sent', async () => {
        const { sut, ctx, auth, bob, copy, assetIds } = await setup();
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        const { album: local } = await ctx.newAlbum({ ownerId: bob.id });
        fakePeer([{ success: true }]);

        await expect(
          sut.addAssetsToAlbums(auth, { albumIds: [copy, local.id], assetIds: [asset.id] }),
        ).resolves.toEqual({ success: true });

        await expect(assetIds(copy)).resolves.toContain(asset.id);
        await expect(assetIds(local.id)).resolves.toEqual([asset.id]);
      });

      it('leaves the local album unchanged when the home cannot be reached', async () => {
        const home = '127.0.0.1:1';
        const { sut, ctx, auth, bob, copy, assetIds } = await setup({ home });
        vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${home}`);
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        const { album: local } = await ctx.newAlbum({ ownerId: bob.id });

        await expect(sut.addAssetsToAlbums(auth, { albumIds: [copy, local.id], assetIds: [asset.id] })).rejects.toThrow(
          BadGatewayException,
        );

        await expect(assetIds(local.id)).resolves.toEqual([]);
      });

      it('reports no_permission when every part of an addition to albums said so', async () => {
        const { sut, ctx, auth, bob, copy } = await setup();
        const { user: alice } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: alice.id });
        const { album } = await ctx.newAlbum({ ownerId: alice.id }, [asset.id]);
        await ctx.newAlbumUser({ albumId: album.id, userId: bob.id });
        fakePeer([{ success: false, error: 'no_permission' }]);

        await expect(sut.addAssetsToAlbums(auth, { albumIds: [copy], assetIds: [asset.id] })).resolves.toEqual({
          success: false,
          error: 'no_permission',
        });
      });

      it("reports the home's refusal, not duplicate, when the only other part already had the photo", async () => {
        const { sut, ctx, auth, bob, copy } = await setup();
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        const { album: local } = await ctx.newAlbum({ ownerId: bob.id }, [asset.id]);
        fakePeer([{ success: false, error: 'not_found' }]);

        await expect(
          sut.addAssetsToAlbums(auth, { albumIds: [copy, local.id], assetIds: [asset.id] }),
        ).resolves.toEqual({ success: false, error: 'not_found' });
      });

      it('reports duplicate when every part already had the photo', async () => {
        const { sut, ctx, auth, bob, shadowDan, copy, photoCopy } = await setup();
        const { album: local } = await ctx.newAlbum({ ownerId: bob.id }, [photoCopy.id]);
        await ctx.newAlbumUser({ albumId: local.id, userId: shadowDan, role: AlbumUserRole.Editor });
        fakePeer([{ success: false, error: 'duplicate' }]);

        await expect(
          sut.addAssetsToAlbums(auth, { albumIds: [copy, local.id], assetIds: [photoCopy.id] }),
        ).resolves.toEqual({ success: false, error: 'duplicate' });
      });

      it("sends nothing for a remote album the user can't add to", async () => {
        const { sut, ctx, auth, bob, copy } = await setup({ role: AlbumUserRole.Viewer });
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        const call = vi.spyOn(client, 'forInstance');

        await expect(sut.addAssetsToAlbums(auth, { albumIds: [copy], assetIds: [asset.id] })).resolves.toEqual({
          success: false,
          error: 'no_permission',
        });

        expect(call).not.toHaveBeenCalled();
      });

      it('reads the assets once for two remote albums', async () => {
        const context = await setup();
        const { sut, ctx, auth, bob, copy, assetIds } = context;
        const second = await addSecondAlbum(context);
        const { asset } = await ctx.newAsset({ ownerId: bob.id });
        const addAlbumAssets = fakePeer([{ success: true }], [{ success: true }]);
        const read = vi.spyOn(PeerAssetSync.prototype, 'getByIds');

        await sut.addAssetsToAlbums(auth, { albumIds: [copy, second.copy], assetIds: [asset.id] });

        expect(addAlbumAssets).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledTimes(1);
        await expect(assetIds(second.copy)).resolves.toContain(asset.id);
      });
    });
  });

  describe('addUsers', () => {
    describe('over HTTP, to itself', () => {
      it('adds a second local user to the real album and then the copy, and answers with the album listing them', async () => {
        const { sut, ctx, auth, real, copy, roles } = await setup();
        const { user: eve } = await ctx.newUser();

        const album = await sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] });

        expect(album.albumUsers).toContainEqual(
          expect.objectContaining({ role: AlbumUserRole.Viewer, user: expect.objectContaining({ id: eve.id }) }),
        );
        await expect(roles(real.id)).resolves.toMatchObject({ [eve.id]: AlbumUserRole.Viewer });
        await expect(roles(copy)).resolves.toMatchObject({ [eve.id]: AlbumUserRole.Viewer });
      });

      it("gives the home's refusal of a viewer, and changes neither", async () => {
        const { sut, ctx, auth, real, copy, roles } = await setup({ role: AlbumUserRole.Viewer });
        const { user: eve } = await ctx.newUser();

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] }),
        ).rejects.toThrow(new BadRequestException('Not found or no album.share access'));

        await expect(roles(real.id)).resolves.not.toHaveProperty(eve.id);
        await expect(roles(copy)).resolves.not.toHaveProperty(eve.id);
      });

      it('leaves the copy alone and raises no notice when the home cannot be reached', async () => {
        const home = '127.0.0.1:1';
        const { sut, ctx, auth, copy, roles } = await setup({ home });
        const { user: eve } = await ctx.newUser();
        vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${home}`);

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] }),
        ).rejects.toThrow(BadGatewayException);

        await expect(roles(copy)).resolves.not.toHaveProperty(eve.id);
        expect(invitesOf(ctx)).toHaveLength(0);
      });

      it('calls no one for an album whose home is this instance', async () => {
        const { sut, ctx, auth, roles } = await setup();
        const { user: eve } = await ctx.newUser();
        const { album } = await ctx.newAlbum({ ownerId: auth.user.id });
        const call = vi.spyOn(client, 'forInstance');

        await sut.addUsers(auth, album.id, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] });

        expect(call).not.toHaveBeenCalled();
        await expect(roles(album.id)).resolves.toMatchObject({ [eve.id]: AlbumUserRole.Viewer });
      });
    });

    describe('with a fake peer', () => {
      it('sends a local user as their ID here and a shadow user as their instance and ID there', async () => {
        const { sut, ctx, auth, real, copy } = await setup();
        const { user: eve } = await ctx.newUser();
        const remoteId = randomUUID();
        const zed = await insertShadowUser(db, { instance: name, remoteId, name: 'Zed' });
        const addAlbumMembers = fakeMemberPeer();

        await sut.addUsers(auth, copy, {
          albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }, { userId: zed }],
        });

        expect(addAlbumMembers).toHaveBeenCalledWith(real.id, {
          userId: auth.user.id,
          members: [
            { userId: eve.id, instance: name, role: AlbumUserRole.Viewer },
            { userId: remoteId, instance: name, role: AlbumUserRole.Editor },
          ],
        });
      });

      it('refuses an indirect shadow user, and calls no one', async () => {
        const { sut, auth, copy, carol } = await setup();
        const call = vi.spyOn(client, 'forInstance');

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: carol, role: AlbumUserRole.Viewer }] }),
        ).rejects.toThrow(new BadRequestException('Cannot share with a user of a server that is not trusted'));

        expect(call).not.toHaveBeenCalled();
      });

      it('refuses a role of owner, and calls no one', async () => {
        const { sut, ctx, auth, copy } = await setup();
        const { user: eve } = await ctx.newUser();
        const call = vi.spyOn(client, 'forInstance');

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Owner }] }),
        ).rejects.toThrow(new BadRequestException('Cannot add another owner'));

        expect(call).not.toHaveBeenCalled();
      });

      it("raises the notice once for a local user, with the acting user's name, and none for a shadow user", async () => {
        const { sut, ctx, auth, bob, copy } = await setup();
        const { user: eve } = await ctx.newUser();
        const zed = await insertShadowUser(db, { instance: 'd.example', name: 'Zed' });
        vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},d.example`);
        fakeMemberPeer();

        await sut.addUsers(auth, copy, {
          albumUsers: [
            { userId: eve.id, role: AlbumUserRole.Viewer },
            { userId: zed, role: AlbumUserRole.Viewer },
          ],
        });

        expect(invitesOf(ctx)).toEqual([['AlbumInvite', { id: copy, userId: eve.id, senderName: bob.name }]]);
      });

      it('raises nothing when the pull added the member to the copy during the call, and succeeds', async () => {
        const { sut, ctx, auth, copy, roles } = await setup();
        const { user: eve } = await ctx.newUser();
        fakeMemberPeer(
          vi.fn(async () => {
            await ctx.newAlbumUser({ albumId: copy, userId: eve.id, role: AlbumUserRole.Viewer });
          }),
        );

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] }),
        ).resolves.toBeDefined();

        expect(invitesOf(ctx)).toHaveLength(0);
        await expect(roles(copy)).resolves.toMatchObject({ [eve.id]: AlbumUserRole.Viewer });
      });

      it('leaves no invite for the pull to raise afterwards', async () => {
        const { sut, ctx, auth, real, copy } = await setup();
        const { user: eve } = await ctx.newUser();
        fakeMemberPeer();
        await sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] });
        const handlers = new PeerAlbumHandlers(
          new RemoteAlbumRepository(),
          new RemoteAssetRepository(),
          new ShadowUserRepository(db),
          LoggingRepository.create(),
        );

        const effects = await db.transaction().execute((trx) =>
          handlers.member.apply(trx, name, [
            {
              albumId: real.id,
              userId: eve.id,
              instance: name,
              role: AlbumUserRole.Viewer,
              inviterId: null,
              inviterInstance: null,
            },
          ]),
        );

        expect(effects).toEqual([{ type: 'albumChanged', albumId: copy, listChanged: true, userIds: [] }]);
      });

      it('adds nobody and raises nothing for a member already in the copy, and leaves their role', async () => {
        const { sut, ctx, auth, copy, roles } = await setup();
        const { user: eve } = await ctx.newUser();
        await ctx.newAlbumUser({ albumId: copy, userId: eve.id, role: AlbumUserRole.Viewer });
        fakeMemberPeer();

        await sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Editor }] });

        expect(invitesOf(ctx)).toHaveLength(0);
        await expect(roles(copy)).resolves.toMatchObject({ [eve.id]: AlbumUserRole.Viewer });
      });

      it('sends 100 to a request, and keeps the members and notices of the requests before a failure', async () => {
        const { sut, ctx, auth, copy, roles } = await setup();
        const users = await Promise.all(Array.from({ length: 101 }, () => ctx.newUser()));
        const addAlbumMembers = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('down'));
        fakeMemberPeer(addAlbumMembers);

        await expect(
          sut.addUsers(auth, copy, {
            albumUsers: users.map(({ user }) => ({ userId: user.id, role: AlbumUserRole.Viewer })),
          }),
        ).rejects.toThrow('down');

        expect(addAlbumMembers.mock.calls.map(([, write]) => write.members.length)).toEqual([100, 1]);
        const members = await roles(copy);
        expect(users.filter(({ user }) => user.id in members)).toHaveLength(100);
        expect(members).not.toHaveProperty(users[100].user.id);
        expect(invitesOf(ctx)).toHaveLength(100);
      });

      it('answers 400 with the generic message when the home refuses with write_refused, and leaves the copy alone', async () => {
        const { sut, ctx, auth, copy, roles } = await setup();
        const { user: eve } = await ctx.newUser();
        fakeMemberPeer(vi.fn().mockRejectedValue(new WriteRefusedByPeerError('refused')));

        await expect(
          sut.addUsers(auth, copy, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] }),
        ).rejects.toThrow(new BadRequestException("The album's instance refused the write"));

        await expect(roles(copy)).resolves.not.toHaveProperty(eve.id);
        expect(invitesOf(ctx)).toHaveLength(0);
      });
    });
  });

  describe('removeUser', () => {
    it('removes a member of another instance from the real album and then the copy', async () => {
      const { sut, auth, real, copy, carol, roles } = await setup();

      await sut.removeUser(auth, copy, carol);

      await expect(roles(real.id)).resolves.not.toHaveProperty(carol);
      await expect(roles(copy)).resolves.not.toHaveProperty(carol);
    });

    it("gives the home's refusal of a viewer, and changes neither", async () => {
      const { sut, auth, real, copy, carol, roles } = await setup({ role: AlbumUserRole.Viewer });

      await expect(sut.removeUser(auth, copy, carol)).rejects.toThrow(BadRequestException);

      await expect(roles(real.id)).resolves.toHaveProperty(carol);
      await expect(roles(copy)).resolves.toHaveProperty(carol);
    });

    it('sends leaving as the user and this instance, and removes the user from the copy', async () => {
      const { sut, auth, real, copy, roles } = await setup({ role: AlbumUserRole.Viewer });
      const removeAlbumMember = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(client, 'forInstance').mockReturnValue({ removeAlbumMember } as never);

      await sut.removeUser(auth, copy, auth.user.id);

      expect(removeAlbumMember).toHaveBeenCalledWith(real.id, {
        userId: auth.user.id,
        member: { userId: auth.user.id, instance: name },
      });
      await expect(roles(copy)).resolves.not.toHaveProperty(auth.user.id);
    });

    it('leaves when the pull removed the user from the copy during the call', async () => {
      const { sut, auth, copy } = await setup({ role: AlbumUserRole.Viewer });
      const removeAlbumMember = vi.fn(async () => {
        await db.deleteFrom('album_user').where('albumId', '=', copy).where('userId', '=', auth.user.id).execute();
      });
      vi.spyOn(client, 'forInstance').mockReturnValue({ removeAlbumMember } as never);

      await expect(sut.removeUser(auth, copy, auth.user.id)).resolves.toBeUndefined();
    });
  });

  describe('an album homed here', () => {
    describe('addAssets', () => {
      it('adds the photo of a member, and refuses that of a user who is not one', async () => {
        const { sut, auth, photoCopy, own, remoteOwner, newLocalAlbum, assetIds } = await setupLocal();
        const withoutOwner = await newLocalAlbum();
        const withOwner = await newLocalAlbum([], remoteOwner);

        await expect(sut.addAssets(auth, withoutOwner.id, { ids: [photoCopy.id, own.id] })).resolves.toEqual([
          { id: photoCopy.id, success: false, error: 'no_permission' },
          { id: own.id, success: true },
        ]);
        await expect(sut.addAssets(auth, withOwner.id, { ids: [photoCopy.id] })).resolves.toEqual([
          { id: photoCopy.id, success: true },
        ]);

        await expect(assetIds(withoutOwner.id)).resolves.toEqual([own.id]);
        await expect(assetIds(withOwner.id)).resolves.toEqual([photoCopy.id]);
      });

      it('keeps the answers in the order asked when an id is named twice', async () => {
        const { sut, auth, photoCopy, own, newLocalAlbum } = await setupLocal();
        const album = await newLocalAlbum();

        await expect(sut.addAssets(auth, album.id, { ids: [own.id, photoCopy.id, own.id] })).resolves.toEqual([
          { id: own.id, success: true },
          { id: photoCopy.id, success: false, error: 'no_permission' },
          { id: own.id, success: false, error: 'duplicate' },
        ]);
      });
    });

    describe('addAssetsToAlbums', () => {
      it('adds a photo only to the albums its owner is in', async () => {
        const { sut, auth, photoCopy, remoteOwner, newLocalAlbum, assetIds } = await setupLocal();
        const without = await newLocalAlbum();
        const within = await newLocalAlbum([], remoteOwner);

        await expect(
          sut.addAssetsToAlbums(auth, { albumIds: [without.id, within.id], assetIds: [photoCopy.id] }),
        ).resolves.toEqual({ success: true });

        await expect(assetIds(without.id)).resolves.toEqual([]);
        await expect(assetIds(within.id)).resolves.toEqual([photoCopy.id]);
      });

      it('reports no_permission when every album refuses', async () => {
        const { sut, auth, photoCopy, newLocalAlbum } = await setupLocal();
        const album = await newLocalAlbum();

        await expect(sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [photoCopy.id] })).resolves.toEqual({
          success: false,
          error: 'no_permission',
        });
      });
    });

    describe('create', () => {
      it('leaves out the photo of a user of another instance who is not in the album', async () => {
        const { sut, auth, photoCopy, own, assetIds } = await setupLocal();

        const album = await sut.create(auth, { albumName: 'New', assetIds: [photoCopy.id, own.id] });

        await expect(assetIds(album.id)).resolves.toEqual([own.id]);
      });

      it('keeps the photo of a user who is in the album', async () => {
        const { sut, auth, photoCopy, remoteOwner, assetIds } = await setupLocal();

        const album = await sut.create(auth, {
          albumName: 'New',
          assetIds: [photoCopy.id],
          albumUsers: [{ userId: remoteOwner, role: AlbumUserRole.Editor }],
        });

        await expect(assetIds(album.id)).resolves.toEqual([photoCopy.id]);
      });

      it('refuses an indirect member, and creates no album', async () => {
        const { sut, auth, carol } = await setupLocal();
        const before = await db.selectFrom('album').select('id').execute();

        await expect(
          sut.create(auth, { albumName: 'New', albumUsers: [{ userId: carol, role: AlbumUserRole.Viewer }] }),
        ).rejects.toThrow(new BadRequestException('Cannot share with a user of a server that is not trusted'));

        await expect(db.selectFrom('album').select('id').execute()).resolves.toHaveLength(before.length);
      });
    });

    describe('addUsers', () => {
      const refusal = new BadRequestException('Cannot share with a user of a server that is not trusted');

      it('refuses an indirect shadow user, and adds nobody, not even a local user named with her', async () => {
        const { sut, ctx, auth, carol, newLocalAlbum, roles } = await setupLocal();
        const { user: eve } = await ctx.newUser();
        const album = await newLocalAlbum();

        await expect(
          sut.addUsers(auth, album.id, {
            albumUsers: [
              { userId: eve.id, role: AlbumUserRole.Editor },
              { userId: carol, role: AlbumUserRole.Viewer },
            ],
          }),
        ).rejects.toThrow(refusal);

        await expect(roles(album.id)).resolves.toEqual({ [auth.user.id]: AlbumUserRole.Owner });
      });

      it('adds a shadow user of a listed instance and a local user', async () => {
        const { sut, ctx, auth, remoteOwner, newLocalAlbum, roles } = await setupLocal();
        const { user: eve } = await ctx.newUser();
        const album = await newLocalAlbum();

        await sut.addUsers(auth, album.id, {
          albumUsers: [
            { userId: remoteOwner, role: AlbumUserRole.Viewer },
            { userId: eve.id, role: AlbumUserRole.Editor },
          ],
        });

        await expect(roles(album.id)).resolves.toEqual({
          [auth.user.id]: AlbumUserRole.Owner,
          [remoteOwner]: AlbumUserRole.Viewer,
          [eve.id]: AlbumUserRole.Editor,
        });
      });

      it('adds the same shadow user once her instance is on the list', async () => {
        const { sut, auth, carol, newLocalAlbum, roles } = await setupLocal();
        const album = await newLocalAlbum();
        const dto = { albumUsers: [{ userId: carol, role: AlbumUserRole.Viewer }] };
        await expect(sut.addUsers(auth, album.id, dto)).rejects.toThrow(refusal);

        vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},c.example`);
        await sut.addUsers(auth, album.id, dto);

        await expect(roles(album.id)).resolves.toMatchObject({ [carol]: AlbumUserRole.Viewer });
      });

      describe('the inviter', () => {
        it('is the editor who added a member', async () => {
          const { sut, ctx, newLocalAlbum } = await setupLocal();
          const { user: editor } = await ctx.newUser();
          const { user: eve } = await ctx.newUser();
          const album = await newLocalAlbum([], editor.id);

          await sut.addUsers({ user: editor }, album.id, {
            albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }],
          });

          expect(await inviterOf(album.id, eve.id)).toBe(editor.id);
        });

        it('is not recorded for the members an album was created with', async () => {
          const { sut, ctx, auth } = await setupLocal();
          const { user: eve } = await ctx.newUser();

          const album = await sut.create(auth, {
            albumName: 'New',
            albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }],
          });

          expect(await inviterOf(album.id, eve.id)).toBeUndefined();
          expect(await inviterOf(album.id, auth.user.id)).toBeUndefined();
        });

        it('stays with the first inviter when a member is named again', async () => {
          const { sut, ctx, auth, newLocalAlbum } = await setupLocal();
          const { user: editor } = await ctx.newUser();
          const { user: eve } = await ctx.newUser();
          const album = await newLocalAlbum([], editor.id);
          await sut.addUsers(auth, album.id, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] });

          await sut.addUsers({ user: editor }, album.id, {
            albumUsers: [{ userId: eve.id, role: AlbumUserRole.Editor }],
          });

          expect(await inviterOf(album.id, eve.id)).toBe(auth.user.id);
        });

        it('is the new inviter of a member who left and was added by someone else', async () => {
          const { sut, ctx, auth, newLocalAlbum } = await setupLocal();
          const { user: editor } = await ctx.newUser();
          const { user: eve } = await ctx.newUser();
          const album = await newLocalAlbum([], editor.id);
          await sut.addUsers(auth, album.id, { albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }] });
          await sut.removeUser(auth, album.id, eve.id);

          await sut.addUsers({ user: editor }, album.id, {
            albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }],
          });

          expect(await inviterOf(album.id, eve.id)).toBe(editor.id);
        });

        it('is recorded for nobody when the add is refused', async () => {
          const { sut, ctx, auth, carol, newLocalAlbum } = await setupLocal();
          const { user: eve } = await ctx.newUser();
          const album = await newLocalAlbum();

          await expect(
            sut.addUsers(auth, album.id, {
              albumUsers: [
                { userId: eve.id, role: AlbumUserRole.Editor },
                { userId: carol, role: AlbumUserRole.Viewer },
              ],
            }),
          ).rejects.toThrow(refusal);

          expect(await inviterOf(album.id, eve.id)).toBeUndefined();
        });

        it('is recorded for nobody when the caller cannot share the album', async () => {
          const { sut, ctx, newLocalAlbum } = await setupLocal();
          const { user: stranger } = await ctx.newUser();
          const { user: eve } = await ctx.newUser();
          const album = await newLocalAlbum();

          await expect(
            sut.addUsers({ user: stranger }, album.id, {
              albumUsers: [{ userId: eve.id, role: AlbumUserRole.Viewer }],
            }),
          ).rejects.toThrow();

          expect(await inviterOf(album.id, eve.id)).toBeUndefined();
        });
      });
    });

    describe('removeUser', () => {
      it("takes a removed member's photos out of the album, and the cover with them", async () => {
        const { sut, auth, photoCopy, own, remoteOwner, newLocalAlbum, assetIds, read } = await setupLocal();
        const album = await newLocalAlbum([photoCopy.id, own.id], remoteOwner);
        await db.updateTable('album').set({ albumThumbnailAssetId: photoCopy.id }).where('id', '=', album.id).execute();

        await sut.removeUser(auth, album.id, remoteOwner);

        await expect(assetIds(album.id)).resolves.toEqual([own.id]);
        await expect(read(album.id)).resolves.toMatchObject({ albumThumbnailAssetId: own.id });
      });

      it("takes a removed member's photos out of that album only", async () => {
        const { sut, auth, photoCopy, own, remoteOwner, newLocalAlbum, assetIds } = await setupLocal();
        const album = await newLocalAlbum([photoCopy.id, own.id], remoteOwner);
        const other = await newLocalAlbum([photoCopy.id], remoteOwner);

        await sut.removeUser(auth, album.id, remoteOwner);

        await expect(assetIds(album.id)).resolves.toEqual([own.id]);
        await expect(assetIds(other.id)).resolves.toEqual([photoCopy.id]);
      });

      it('takes the photos of a member of another instance who leaves', async () => {
        const { sut, auth, photoCopy, own, remoteOwner, newLocalAlbum, assetIds } = await setupLocal();
        const album = await newLocalAlbum([photoCopy.id, own.id], remoteOwner);

        await sut.removeUser({ user: { ...auth.user, id: remoteOwner } } as never, album.id, remoteOwner);

        await expect(assetIds(album.id)).resolves.toEqual([own.id]);
      });

      it("leaves a local member's photos in the album", async () => {
        const { sut, ctx, auth, own, newLocalAlbum, assetIds } = await setupLocal();
        const { user: eve } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: eve.id });
        const album = await newLocalAlbum([own.id, asset.id], eve.id);

        await sut.removeUser(auth, album.id, eve.id);

        const remaining = await assetIds(album.id);
        expect(remaining.toSorted()).toEqual([own.id, asset.id].toSorted());
      });
    });
  });

  describe('updateUser', () => {
    it("changes a member's role in the real album and then the copy", async () => {
      const { sut, auth, real, copy, carol, roles } = await setup();

      await sut.updateUser(auth, copy, carol, { role: AlbumUserRole.Editor });

      await expect(roles(real.id)).resolves.toMatchObject({ [carol]: AlbumUserRole.Editor });
      await expect(roles(copy)).resolves.toMatchObject({ [carol]: AlbumUserRole.Editor });
    });

    it("gives the home's refusal of a viewer, and changes neither", async () => {
      const { sut, auth, real, copy, carol, roles } = await setup({ role: AlbumUserRole.Viewer });

      await expect(sut.updateUser(auth, copy, carol, { role: AlbumUserRole.Editor })).rejects.toThrow(
        BadRequestException,
      );

      await expect(roles(real.id)).resolves.toMatchObject({ [carol]: AlbumUserRole.Viewer });
      await expect(roles(copy)).resolves.toMatchObject({ [carol]: AlbumUserRole.Viewer });
    });
  });
});
