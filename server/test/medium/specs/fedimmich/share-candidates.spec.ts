import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole, SystemMetadataKey } from 'src/enum.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { ShareCandidatesService } from 'src/fedimmich/share-candidates.service.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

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

const setup = (database = defaultDatabase) => {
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
  return { sut, ctx };
};

const newShadowUser = async (instance: string) => {
  const userId = randomUUID();
  await new ShadowUserRepository(defaultDatabase).upsert({
    instance,
    userId,
    handle: `user-${userId}@${instance}`,
    name: userId,
  });
  return userId;
};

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
