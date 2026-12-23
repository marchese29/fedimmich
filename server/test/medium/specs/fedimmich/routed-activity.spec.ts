import { registerSchemas } from '@immich/nestjs-standard-schema';
import { BadGatewayException, BadRequestException, INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { excludePaths } from 'src/constants.js';
import { ReactionLevel, ReactionType } from 'src/dtos/activity.dto.js';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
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
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteActivityRepository } from 'src/fedimmich/remote-activity.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RoutedActivityService } from 'src/fedimmich/routed-activity.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { GlobalValidationPipe } from 'src/middleware/global-validation.pipe.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { ActivityService } from 'src/services/activity.service.js';
import { AuthService } from 'src/services/auth.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

const THIRD = 'c.example';
const UNREACHABLE = '127.0.0.1:1';

/** What a home sends for one activity. */
const peerActivity = (fields: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  createdAt: new Date().toISOString(),
  type: ReactionType.COMMENT,
  comment: 'hello',
  user: { instance: THIRD, userId: randomUUID() },
  asset: null,
  ...fields,
});

/** An instance that calls itself: one album is both the real one and, as a second row, a copy of it. */
describe(RoutedActivityService.name, () => {
  let db: Kysely<DB>;
  let app: INestApplication;
  let name: string;
  let client: PeerClient;
  let homeActivities: ActivityService;

  const newActivityService = () => {
    const { sut, ctx } = newMediumService(ActivityService, {
      database: db,
      real: [
        AccessRepository,
        ActivityRepository,
        AlbumRepository,
        AlbumUserRepository,
        AssetRepository,
        UserRepository,
      ],
      mock: [LoggingRepository, ResourceRepository],
    });
    return { sut, ctx };
  };

  const newService = () => {
    const { sut, ctx } = newMediumService(RoutedActivityService, {
      database: db,
      real: [
        AccessRepository,
        ActivityRepository,
        AlbumRepository,
        AlbumUserRepository,
        AssetRepository,
        UserRepository,
      ],
      mock: [LoggingRepository, ResourceRepository],
    });
    const albumWriteRouter = new AlbumWriteRouter(
      db,
      new RemoteAlbumRepository(),
      // Read at call time: the app that holds the client is built after the service.
      { forInstance: (instance: string) => client.forInstance(instance) } as PeerClient,
      LoggingRepository.create(),
    );
    Object.assign(sut, {
      albumWriteRouter,
      db,
      remoteActivityRepository: new RemoteActivityRepository(db),
      remoteAssetRepository: new RemoteAssetRepository(),
      shadowUserRepository: new ShadowUserRepository(db),
    });
    return { sut, ctx };
  };

  /** Replaces the home with one whose answers are forced. */
  const fakePeer = (methods: Record<string, unknown>) => {
    vi.spyOn(client, 'forInstance').mockReturnValue(methods as never);
  };

  const remembered = async (albumId: string) => {
    const rows = await db
      .withTables<{ fedimmich_remote_activity: { albumId: string; activityId: string } }>()
      .selectFrom('fedimmich_remote_activity')
      .select('activityId')
      .where('albumId', '=', albumId)
      .execute();
    return rows.map(({ activityId }) => activityId).toSorted();
  };

  const activityIds = async (albumId: string) => {
    const rows = await db.selectFrom('activity').select('id').where('albumId', '=', albumId).execute();
    return rows.map(({ id }) => id).toSorted();
  };

  /** Dan's real album and a copy of it, shared with Bob and Carol, both holding one photo of Carol's. */
  const setup = async ({ home = name, isActivityEnabled = true } = {}) => {
    const { sut, ctx } = newService();
    const { user: dan } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const carolRemoteId = randomUUID();
    const carol = await insertShadowUser(db, { instance: THIRD, remoteId: carolRemoteId, name: 'Carol' });
    const { asset: photo } = await ctx.newAsset({
      ownerId: carol,
      originalPath: `fedimmich://${THIRD}/${randomUUID()}/original.jpg`,
    });
    const photoRemoteId = await insertRemoteAssetRow(db, photo.id, THIRD);

    const { album: real } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip', isActivityEnabled }, [photo.id]);
    const shadowBob = await insertShadowUser(db, { instance: name, remoteId: bob.id, name: 'Bob' });
    await ctx.newAlbumUser({ albumId: real.id, userId: shadowBob, role: AlbumUserRole.Editor });
    await ctx.newAlbumUser({ albumId: real.id, userId: carol, role: AlbumUserRole.Viewer });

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
        isActivityEnabled,
        order: AssetOrder.Desc,
      }),
    );
    await ctx.newAlbumUser({ albumId: copy, userId: bob.id, role: AlbumUserRole.Editor });
    await ctx.newAlbumUser({ albumId: copy, userId: carol, role: AlbumUserRole.Viewer });
    await ctx.newAlbumAsset({ albumId: copy, assetId: photo.id });

    return {
      sut,
      ctx,
      auth: factory.auth({ user: bob }),
      danAuth: factory.auth({ user: dan }),
      shadowBobAuth: factory.auth({ user: { id: shadowBob } }),
      dan,
      bob,
      carol,
      carolRemoteId,
      real,
      copy,
      photo,
      photoRemoteId,
    };
  };

  beforeAll(async () => {
    db = await getKyselyDB();
    homeActivities = newActivityService().sut;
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
          provide: PeerActivityService,
          useValue: new PeerActivityService(
            db,
            new PeerActor(db, new ShadowUserRepository(db), new RemoteAlbumRepository(), LoggingRepository.create()),
            new ShadowUserRepository(db),
            new RemoteAlbumRepository(),
            new RemoteAssetRepository(),
            homeActivities,
          ),
        },
        { provide: PeerWriteService, useValue: {} },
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

  it('gives an album whose home is this instance to Immich, and calls no one', async () => {
    const { sut, ctx, auth } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: auth.user.id });
    const call = vi.spyOn(client, 'forInstance');

    const { value } = await sut.create(auth, { albumId: album.id, type: ReactionType.COMMENT, comment: 'mine' });

    await expect(sut.getAll(auth, { albumId: album.id })).resolves.toMatchObject([{ id: value.id, comment: 'mine' }]);
    await expect(sut.getStatistics(auth, { albumId: album.id })).resolves.toEqual({ comments: 1, likes: 0 });
    await sut.delete(auth, value.id);
    await expect(sut.getAll(auth, { albumId: album.id })).resolves.toEqual([]);
    expect(call).not.toHaveBeenCalled();
    await expect(remembered(album.id)).resolves.toEqual([]);
  });

  describe('getAll', () => {
    it("lists the copy's comments with this instance's users and assets, and remembers them", async () => {
      const { sut, auth, danAuth, shadowBobAuth, real, copy, dan, bob, photo } = await setup();
      const first = await homeActivities.create(danAuth, {
        albumId: real.id,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'from Dan',
      });
      const second = await homeActivities.create(shadowBobAuth, {
        albumId: real.id,
        type: ReactionType.COMMENT,
        comment: 'from Bob',
      });

      const found = await sut.getAll(auth, { albumId: copy });

      expect(found.map(({ id, comment, assetId, user }) => ({ id, comment, assetId, userId: user.id }))).toEqual([
        { id: first.value.id, comment: 'from Dan', assetId: photo.id, userId: dan.id },
        { id: second.value.id, comment: 'from Bob', assetId: null, userId: bob.id },
      ]);
      expect(found[0].user).toMatchObject({ name: dan.name, email: dan.email });
      await expect(remembered(copy)).resolves.toEqual([first.value.id, second.value.id].toSorted());
    });

    it('sends the photo, author, type and level as origins', async () => {
      const { sut, auth, copy, photo, photoRemoteId, bob } = await setup();
      const searchActivities = vi.fn().mockResolvedValue({ activities: [] });
      fakePeer({ searchActivities });

      await sut.getAll(auth, {
        albumId: copy,
        assetId: photo.id,
        userId: bob.id,
        type: ReactionType.LIKE,
        level: ReactionLevel.ASSET,
      });

      expect(searchActivities).toHaveBeenCalledWith(expect.any(String), {
        userId: bob.id,
        asset: { assetId: photoRemoteId, assetInstance: THIRD },
        author: { userId: bob.id, instance: name },
        type: ReactionType.LIKE,
        level: ReactionLevel.ASSET,
      });
    });

    it('answers nothing, without calling the home, for a photo that names no asset', async () => {
      const { sut, auth, copy } = await setup();
      const call = vi.spyOn(client, 'forInstance');

      await expect(sut.getAll(auth, { albumId: copy, assetId: randomUUID() })).resolves.toEqual([]);

      expect(call).not.toHaveBeenCalled();
    });

    it("leaves out a comment of an author or a photo that this instance does not have, and keeps the home's order", async () => {
      const { sut, auth, copy, carol, carolRemoteId, photo, photoRemoteId } = await setup();
      const known = { instance: THIRD, userId: carolRemoteId };
      const answer = [
        peerActivity({ comment: 'one', user: known, asset: { assetId: photoRemoteId, assetInstance: THIRD } }),
        peerActivity({ comment: 'unknown author' }),
        peerActivity({ comment: 'two', user: known }),
        peerActivity({ comment: 'unknown photo', user: known, asset: { assetId: randomUUID(), assetInstance: THIRD } }),
        peerActivity({ comment: 'three', user: known }),
      ];
      fakePeer({ searchActivities: vi.fn().mockResolvedValue({ activities: answer }) });

      const found = await sut.getAll(auth, { albumId: copy });

      expect(found.map(({ comment, assetId, user }) => [comment, assetId, user.id])).toEqual([
        ['one', photo.id, carol],
        ['two', null, carol],
        ['three', null, carol],
      ]);
      await expect(remembered(copy)).resolves.toEqual([answer[0].id, answer[2].id, answer[4].id].toSorted());
    });

    it('leaves out a comment of an author who is deleted, and one on a photo that is trashed', async () => {
      const { sut, auth, copy, carol, carolRemoteId, photo, photoRemoteId } = await setup();
      const known = { instance: THIRD, userId: carolRemoteId };
      const answer = [
        peerActivity({ comment: 'on photo', user: known, asset: { assetId: photoRemoteId, assetInstance: THIRD } }),
        peerActivity({ comment: 'on album', user: known }),
      ];
      fakePeer({ searchActivities: vi.fn().mockResolvedValue({ activities: answer }) });

      await db.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', photo.id).execute();
      const withTrashedPhoto = await sut.getAll(auth, { albumId: copy });
      await db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', carol).execute();
      const withDeletedAuthor = await sut.getAll(auth, { albumId: copy });

      expect(withTrashedPhoto.map(({ comment }) => comment)).toEqual(['on album']);
      expect(withDeletedAuthor).toEqual([]);
    });

    it('looks up the photos of a long list in chunks', async () => {
      const { sut, auth, copy, carolRemoteId } = await setup();
      const answer = Array.from({ length: 1001 }, () =>
        peerActivity({
          user: { instance: THIRD, userId: carolRemoteId },
          asset: { assetId: randomUUID(), assetInstance: THIRD },
        }),
      );
      fakePeer({ searchActivities: vi.fn().mockResolvedValue({ activities: answer }) });
      const localIdsOf = vi.spyOn(RemoteAssetRepository.prototype, 'localIdsOf');

      await expect(sut.getAll(auth, { albumId: copy })).resolves.toEqual([]);

      expect(localIdsOf).toHaveBeenCalledTimes(2);
    });

    it("gives the home's refusal of a user it does not know, not an empty list", async () => {
      const { sut, ctx, copy } = await setup();
      const { user } = await ctx.newUser();
      const outsider = factory.auth({ user });

      await expect(sut.getAll(outsider, { albumId: copy })).rejects.toThrow(
        new BadRequestException("The album's instance refused the request"),
      );
    });
  });

  describe('getStatistics', () => {
    it("passes on the home's counts for the album and for one photo", async () => {
      const { sut, auth, danAuth, shadowBobAuth, real, copy, photo } = await setup();
      await homeActivities.create(danAuth, {
        albumId: real.id,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'a',
      });
      await homeActivities.create(shadowBobAuth, { albumId: real.id, assetId: photo.id, type: ReactionType.LIKE });
      await homeActivities.create(shadowBobAuth, { albumId: real.id, type: ReactionType.COMMENT, comment: 'b' });

      await expect(sut.getStatistics(auth, { albumId: copy })).resolves.toEqual({ comments: 2, likes: 1 });
      await expect(sut.getStatistics(auth, { albumId: copy, assetId: photo.id })).resolves.toEqual({
        comments: 1,
        likes: 1,
      });
    });

    it('answers zeros, without calling the home, for a photo that names no asset', async () => {
      const { sut, auth, copy } = await setup();
      const call = vi.spyOn(client, 'forInstance');

      await expect(sut.getStatistics(auth, { albumId: copy, assetId: randomUUID() })).resolves.toEqual({
        comments: 0,
        likes: 0,
      });

      expect(call).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('comments on a photo and on the album at the home, as the shadow user, and remembers both', async () => {
      const { sut, auth, real, copy, photo, bob } = await setup();

      const onPhoto = await sut.create(auth, {
        albumId: copy,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'photo',
      });
      const onAlbum = await sut.create(auth, { albumId: copy, type: ReactionType.COMMENT, comment: 'album' });

      expect(onPhoto).toMatchObject({
        duplicate: false,
        value: { comment: 'photo', assetId: photo.id, user: { id: bob.id } },
      });
      expect(onAlbum).toMatchObject({ duplicate: false, value: { comment: 'album', assetId: null } });
      const ids = [onPhoto.value.id, onAlbum.value.id].toSorted();
      await expect(activityIds(real.id)).resolves.toEqual(ids);
      await expect(remembered(copy)).resolves.toEqual(ids);
      await expect(activityIds(copy)).resolves.toEqual([]);
    });

    it('answers duplicate for a second like on a photo', async () => {
      const { sut, auth, copy, photo } = await setup();

      const first = await sut.create(auth, { albumId: copy, assetId: photo.id, type: ReactionType.LIKE });
      const second = await sut.create(auth, { albumId: copy, assetId: photo.id, type: ReactionType.LIKE });

      expect(first.duplicate).toBe(false);
      expect(second).toMatchObject({ duplicate: true, value: { id: first.value.id } });
    });

    it('refuses a photo that names no asset, without calling the home', async () => {
      const { sut, auth, copy } = await setup();
      const call = vi.spyOn(client, 'forInstance');

      await expect(sut.create(auth, { albumId: copy, assetId: randomUUID(), type: ReactionType.LIKE })).rejects.toThrow(
        BadRequestException,
      );

      expect(call).not.toHaveBeenCalled();
    });

    it("gives the home's refusal with its message, and remembers nothing", async () => {
      const { sut, auth, copy } = await setup({ isActivityEnabled: false });

      await expect(sut.create(auth, { albumId: copy, type: ReactionType.LIKE })).rejects.toThrow(
        new BadRequestException('Not found or no activity.create access'),
      );

      await expect(remembered(copy)).resolves.toEqual([]);
    });
  });

  describe('delete', () => {
    it('deletes at the home of the remembered album and forgets it', async () => {
      const { sut, auth, real, copy } = await setup();
      const { value } = await sut.create(auth, { albumId: copy, type: ReactionType.COMMENT, comment: 'bye' });

      await sut.delete(auth, value.id);

      await expect(activityIds(real.id)).resolves.toEqual([]);
      await expect(remembered(copy)).resolves.toEqual([]);
    });

    it("deletes Bob's comment that the home holds, once it has been listed", async () => {
      const { sut, auth, shadowBobAuth, real, copy } = await setup();
      const { value } = await homeActivities.create(shadowBobAuth, {
        albumId: real.id,
        type: ReactionType.COMMENT,
        comment: 'bye',
      });
      await sut.getAll(auth, { albumId: copy });

      await sut.delete(auth, value.id);

      await expect(activityIds(real.id)).resolves.toEqual([]);
    });

    it("gives Immich's refusal for an ID that was never listed, and calls no one", async () => {
      const { sut, auth, danAuth, real } = await setup();
      const { value } = await homeActivities.create(danAuth, { albumId: real.id, type: ReactionType.LIKE });
      const call = vi.spyOn(client, 'forInstance');

      await expect(sut.delete(auth, value.id)).rejects.toThrow(
        new BadRequestException('Not found or no activity.delete access'),
      );

      expect(call).not.toHaveBeenCalled();
      await expect(activityIds(real.id)).resolves.toEqual([value.id]);
    });

    it("gives the home's refusal for a comment of someone else, and keeps the row", async () => {
      const { sut, auth, danAuth, real, copy } = await setup();
      const { value } = await homeActivities.create(danAuth, {
        albumId: real.id,
        type: ReactionType.COMMENT,
        comment: "Dan's",
      });
      await sut.getAll(auth, { albumId: copy });

      await expect(sut.delete(auth, value.id)).rejects.toThrow(
        new BadRequestException('Not found or no activity.delete access'),
      );

      await expect(activityIds(real.id)).resolves.toEqual([value.id]);
      await expect(remembered(copy)).resolves.toEqual([value.id]);
    });
  });

  describe('when the home cannot be reached', () => {
    beforeEach(() => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${name},${UNREACHABLE}`);
    });

    it('lists nothing and counts zero, without an error', async () => {
      const { sut, auth, copy, photo } = await setup({ home: UNREACHABLE });

      await expect(sut.getAll(auth, { albumId: copy })).resolves.toEqual([]);
      await expect(sut.getStatistics(auth, { albumId: copy, assetId: photo.id })).resolves.toEqual({
        comments: 0,
        likes: 0,
      });
    });

    it('refuses to create or delete', async () => {
      const { sut, auth, copy } = await setup({ home: UNREACHABLE });
      const activityId = randomUUID();
      await new RemoteActivityRepository(db).remember(copy, [activityId]);

      await expect(sut.create(auth, { albumId: copy, type: ReactionType.LIKE })).rejects.toThrow(
        new BadGatewayException("The album's instance could not be reached"),
      );
      await expect(sut.delete(auth, activityId)).rejects.toThrow(BadGatewayException);

      await expect(remembered(copy)).resolves.toEqual([activityId]);
    });
  });
});
