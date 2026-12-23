import { registerSchemas } from '@immich/nestjs-standard-schema';
import { INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { excludePaths } from 'src/constants.js';
import { AlbumUserRole, AssetOrder, SystemMetadataKey } from 'src/enum.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { ShareCandidatesService } from 'src/fedimmich/share-candidates.service.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { GlobalValidationPipe } from 'src/middleware/global-validation.pipe.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

beforeEach(() => {
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'b.example');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const setup = (database = defaultDatabase, { client = {} as PeerClient, logger = LoggingRepository.create() } = {}) => {
  const { sut, ctx } = newMediumService(ShareCandidatesService, {
    database,
    real: [
      AccessRepository,
      AlbumRepository,
      AlbumUserRepository,
      ConfigRepository,
      SystemMetadataRepository,
      UserRepository,
      ShadowUserRepository,
    ],
    mock: [LoggingRepository],
  });
  const albumWriteRouter = new AlbumWriteRouter(database, new RemoteAlbumRepository(), client, logger);
  Object.assign(sut, { albumWriteRouter });
  return { sut, ctx };
};

const instances = (...list: string[]) => list.join(',');

const newShadowUser = (instance: string) => insertShadowUser(defaultDatabase, { instance, name: randomUUID() });

describe(ShareCandidatesService.name, () => {
  it('lists local users and direct shadow users, not indirect ones', async () => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const direct = await newShadowUser('b.example');
    const indirect = await newShadowUser('c.example');

    const users = await sut.getForAlbum(factory.auth({ user: owner }), album.id);
    const ids = users.map(({ id }) => id);

    expect(ids).toEqual(expect.arrayContaining([owner.id, other.id, direct]));
    expect(ids).not.toContain(indirect);
  });

  it('lists no shadow users when no instance is trusted', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '');
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const direct = await newShadowUser('b.example');

    const users = await sut.getForAlbum(factory.auth({ user: owner }), album.id);

    expect(users.map(({ id }) => id)).not.toContain(direct);
  });

  it('allows an editor', async () => {
    const { sut, ctx } = setup();
    const { album, sharedWith } = await ctx.newSharedAlbum({ role: AlbumUserRole.Editor });

    await expect(sut.getForAlbum(factory.auth({ user: sharedWith }), album.id)).resolves.toBeInstanceOf(Array);
  });

  it('refuses a viewer', async () => {
    const { sut, ctx } = setup();
    const { album, sharedWith } = await ctx.newSharedAlbum({ role: AlbumUserRole.Viewer });

    await expect(sut.getForAlbum(factory.auth({ user: sharedWith }), album.id)).rejects.toThrow(
      'Not found or no album.share access',
    );
  });

  it('refuses a non-member', async () => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser();
    const { user: stranger } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });

    await expect(sut.getForAlbum(factory.auth({ user: stranger }), album.id)).rejects.toThrow(
      'Not found or no album.share access',
    );
  });

  it('lists only the caller to a non-admin when public users are off', async () => {
    const database = await getKyselyDB();
    const { sut, ctx } = setup(database);
    await ctx.get(SystemMetadataRepository).set(SystemMetadataKey.SystemConfig, { server: { publicUsers: false } });
    const { album, owner, sharedWith } = await ctx.newSharedAlbum({ role: AlbumUserRole.Editor });

    const users = await sut.getForAlbum(factory.auth({ user: sharedWith }), album.id);

    expect(users.map(({ id }) => id)).toEqual([sharedWith.id]);
    expect(users.map(({ id }) => id)).not.toContain(owner.id);
  });
});

/** An instance that calls itself: the real route answers as the home of a copy. */
describe(`${ShareCandidatesService.name} for an album of another instance`, () => {
  const OTHER = 'b.example';
  const ONLY_HERE = 'c.example';
  const ONLY_HOME = 'd.example';
  const UNREACHABLE = '127.0.0.1:1';
  const NO_ACCESS = 'Not found or no album.share access';

  let app: INestApplication;
  let name: string;
  let client: PeerClient;
  let warn: ReturnType<typeof vi.fn>;

  /** A client whose peers answer with the home's own list, which this instance's list replaces for the length of the call. */
  const homeClient = (homeList: string): PeerClient => {
    const here = process.env.FEDIMMICH_TRUSTED_INSTANCES;
    return {
      forInstance: (instance: string) => ({
        trustedInstances: async () => {
          vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', homeList);
          try {
            return await client.forInstance(instance).trustedInstances();
          } finally {
            vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', here);
          }
        },
      }),
    } as unknown as PeerClient;
  };

  const newService = (peerClient: PeerClient = client, database = defaultDatabase) => {
    warn = vi.fn();
    return setup(database, {
      client: peerClient,
      logger: { setContext: vi.fn(), warn } as unknown as LoggingRepository,
    });
  };

  /** A copy of an album of `home`, in which a new user is an editor. */
  const newCopy = async (
    ctx: ReturnType<typeof setup>['ctx'],
    home: string,
    { role = AlbumUserRole.Editor, database = defaultDatabase } = {},
  ) => {
    const owner = await insertShadowUser(database, { instance: home, name: randomUUID() });
    const copy = await database.transaction().execute((trx) =>
      upsertRemoteAlbum(trx, home, {
        remoteId: randomUUID(),
        ownerId: owner,
        albumName: 'Copy',
        description: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      }),
    );
    const { user } = await ctx.newUser();
    await ctx.newAlbumUser({ albumId: copy, userId: user.id, role });
    return { copy, user, auth: factory.auth({ user }) };
  };

  beforeAll(async () => {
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
        { provide: InstanceKeyRepository, useValue: new InstanceKeyRepository(defaultDatabase) },
        { provide: PeerKeyRepository, useValue: new PeerKeyRepository(defaultDatabase) },
        { provide: PeerActivityService, useValue: {} },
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
  });

  beforeEach(() => {
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', name);
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('offers the shadow users of the home and of the instances both lists hold, and of no others', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name, OTHER, ONLY_HERE));
    const { sut, ctx } = newService(homeClient(instances(name, OTHER, ONLY_HOME)));
    const { auth, copy, user } = await newCopy(ctx, name);
    const ofHome = await insertShadowUser(defaultDatabase, { instance: name, name: randomUUID() });
    const ofBoth = await insertShadowUser(defaultDatabase, { instance: OTHER, name: randomUUID() });
    const ofHere = await insertShadowUser(defaultDatabase, { instance: ONLY_HERE, name: randomUUID() });
    const ofHomeOnly = await insertShadowUser(defaultDatabase, { instance: ONLY_HOME, name: randomUUID() });

    const users = await sut.getForAlbum(auth, copy);
    const ids = users.map(({ id }) => id);

    expect(ids).toEqual(expect.arrayContaining([user.id, ofHome, ofBoth]));
    expect(ids).not.toContain(ofHere);
    expect(ids).not.toContain(ofHomeOnly);
    expect(warn).not.toHaveBeenCalled();
  });

  it("offers the home's shadow users and local users when the home cannot be reached", async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name, UNREACHABLE, OTHER));
    const { sut, ctx } = newService();
    const { auth, copy, user } = await newCopy(ctx, UNREACHABLE);
    const ofHome = await insertShadowUser(defaultDatabase, { instance: UNREACHABLE, name: randomUUID() });
    const ofOther = await insertShadowUser(defaultDatabase, { instance: OTHER, name: randomUUID() });

    const users = await sut.getForAlbum(auth, copy);
    const ids = users.map(({ id }) => id);

    expect(ids).toEqual(expect.arrayContaining([user.id, ofHome]));
    expect(ids).not.toContain(ofOther);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${UNREACHABLE} could not be reached`));
  });

  it('offers local users only when the home is no longer on the list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name, OTHER));
    const { sut, ctx } = newService();
    const { auth, copy, user } = await newCopy(ctx, ONLY_HERE);
    const ofHome = await insertShadowUser(defaultDatabase, { instance: ONLY_HERE, name: randomUUID() });

    const users = await sut.getForAlbum(auth, copy);
    const ids = users.map(({ id }) => id);

    expect(ids).toContain(user.id);
    expect(ids).not.toContain(ofHome);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('is not on the trusted-instance list'));
  });

  it('refuses a viewer without asking the home', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name));
    const { sut, ctx } = newService();
    const { auth, copy } = await newCopy(ctx, name, { role: AlbumUserRole.Viewer });
    const call = vi.spyOn(client, 'forInstance');

    await expect(sut.getForAlbum(auth, copy)).rejects.toThrow(NO_ACCESS);

    expect(call).not.toHaveBeenCalled();
  });

  it('offers only the caller, without asking the home, when public users are off', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name));
    const database = await getKyselyDB();
    const { sut, ctx } = newService(client, database);
    await ctx.get(SystemMetadataRepository).set(SystemMetadataKey.SystemConfig, { server: { publicUsers: false } });
    const { auth, copy, user } = await newCopy(ctx, name, { database });
    const call = vi.spyOn(client, 'forInstance');

    const users = await sut.getForAlbum(auth, copy);

    expect(users.map(({ id }) => id)).toEqual([user.id]);
    expect(call).not.toHaveBeenCalled();
  });

  it('asks no peer for a local album', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', instances(name, OTHER));
    const { sut, ctx } = newService();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    const call = vi.spyOn(client, 'forInstance');

    await sut.getForAlbum(factory.auth({ user }), album.id);

    expect(call).not.toHaveBeenCalled();
  });
});
