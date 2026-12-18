import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const THIRD = 'c.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
});

/** Dan's album, shared with Bob of the peer, holding a photo of Dan's and one of Carol's on a third instance. */
const setup = async (role = AlbumUserRole.Editor) => {
  const { sut: albums, ctx } = newMediumService(AlbumService, {
    database: db,
    real: [AccessRepository, AlbumRepository, AlbumUserRepository, AssetRepository, UserRepository],
    mock: [EventRepository, LoggingRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const sut = new PeerWriteService(
    db,
    new UserRepository(db),
    new ShadowUserRepository(db),
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    albums,
    LoggingRepository.create(),
  );

  const bobId = randomUUID();
  const bob = await insertShadowUser(db, { instance: PEER, remoteId: bobId, name: 'Bob' });
  const carolId = randomUUID();
  const carol = await insertShadowUser(db, { instance: THIRD, remoteId: carolId, name: 'Carol' });
  const { user: dan } = await ctx.newUser();
  const { asset: photo } = await ctx.newAsset({ ownerId: dan.id });
  const { asset: remote } = await ctx.newAsset({
    ownerId: carol,
    originalPath: `fedimmich://${THIRD}/${randomUUID()}/original.jpg`,
  });
  const remoteId = await insertRemoteAssetRow(db, remote.id, THIRD);
  const { album } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip' }, [photo.id, remote.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: bob, role });

  const read = () =>
    db
      .selectFrom('album')
      .select(['albumName', 'description', 'isActivityEnabled', 'order', 'albumThumbnailAssetId'])
      .where('id', '=', album.id)
      .executeTakeFirstOrThrow();

  const assetIds = async () => {
    const rows = await db.selectFrom('album_asset').select('assetId').where('albumId', '=', album.id).execute();
    return rows.map(({ assetId }) => assetId).toSorted();
  };
  const roles = async () => {
    const rows = await db.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', album.id).execute();
    return Object.fromEntries(rows.map(({ userId, role }) => [userId, role]));
  };
  const addCarol = (value = AlbumUserRole.Viewer) =>
    ctx.newAlbumUser({ albumId: album.id, userId: carol, role: value });

  return {
    sut,
    ctx,
    album,
    dan,
    bob,
    bobId,
    carol,
    carolId,
    photo,
    remote,
    remoteId,
    read,
    assetIds,
    roles,
    addCarol,
  };
};

describe(PeerWriteService.name, () => {
  describe('updateAlbum', () => {
    it("changes the album as the peer's user", async () => {
      const { sut, album, bobId, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        name: 'Holiday',
        description: 'Summer',
        order: AssetOrder.Asc,
        isActivityEnabled: false,
      });

      await expect(read()).resolves.toMatchObject({
        albumName: 'Holiday',
        description: 'Summer',
        order: 'asc',
        isActivityEnabled: false,
      });
    });

    it("passes on Immich's refusal of a viewer", async () => {
      const { sut, album, bobId, read } = await setup(AlbumUserRole.Viewer);

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses a user of another instance than the caller', async () => {
      const { sut, album, bobId, read } = await setup();

      await expect(sut.updateAlbum(THIRD, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it("refuses a local user's ID", async () => {
      const { sut, album, dan, read } = await setup();

      await expect(sut.updateAlbum(PEER, album.id, { userId: dan.id, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses a deleted user', async () => {
      const { sut, album, bob, bobId, read } = await setup();
      await db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', bob).execute();

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses an album this instance holds a copy of', async () => {
      const { sut, album, bobId, read } = await setup();
      await db
        .withTables<{ fedimmich_remote_album: { albumId: string; home: string; remoteId: string } }>()
        .insertInto('fedimmich_remote_album')
        .values({ albumId: album.id, home: THIRD, remoteId: randomUUID() })
        .execute();

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('sets a local asset as the cover', async () => {
      const { sut, album, bobId, photo, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        thumbnailAssetId: photo.id,
        thumbnailAssetInstance: THIS,
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: photo.id });
    });

    it('sets a remote asset as the cover', async () => {
      const { sut, album, bobId, remote, remoteId, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        thumbnailAssetId: remoteId,
        thumbnailAssetInstance: THIRD,
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: remote.id });
    });

    it('refuses a cover that is not known', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.updateAlbum(PEER, album.id, {
          userId: bobId,
          thumbnailAssetId: randomUUID(),
          thumbnailAssetInstance: THIRD,
        }),
      ).rejects.toThrow(WriteRefusedException);
    });

    it("passes on Immich's refusal of a cover outside the album", async () => {
      const { sut, ctx, album, dan, bobId } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: dan.id });

      await expect(
        sut.updateAlbum(PEER, album.id, { userId: bobId, thumbnailAssetId: asset.id, thumbnailAssetInstance: THIS }),
      ).rejects.toThrow(new BadRequestException('Invalid album thumbnail'));
    });
  });

  describe('removeAlbumAssets', () => {
    it("removes a local asset and another instance's", async () => {
      const { sut, album, bobId, photo, remoteId, assetIds } = await setup();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [
          { assetId: photo.id, assetInstance: THIS },
          { assetId: remoteId, assetInstance: THIRD },
        ],
      });

      await expect(assetIds()).resolves.toEqual([]);
    });

    it('skips an asset not known', async () => {
      const { sut, album, bobId, photo, remote, assetIds } = await setup();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [
          { assetId: randomUUID(), assetInstance: THIRD },
          { assetId: photo.id, assetInstance: THIS },
        ],
      });

      await expect(assetIds()).resolves.toEqual([remote.id]);
    });

    it('refuses a viewer even when no asset named is known', async () => {
      const { sut, album, bobId } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.removeAlbumAssets(PEER, album.id, {
          userId: bobId,
          assets: [{ assetId: randomUUID(), assetInstance: THIRD }],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('picks another cover when the cover is removed', async () => {
      const { sut, album, bobId, photo, remote, read } = await setup();
      await db.updateTable('album').set({ albumThumbnailAssetId: photo.id }).where('id', '=', album.id).execute();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [{ assetId: photo.id, assetInstance: THIS }],
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: remote.id });
    });

    it("passes on Immich's refusal of a viewer", async () => {
      const { sut, album, bobId, photo, assetIds } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.removeAlbumAssets(PEER, album.id, { userId: bobId, assets: [{ assetId: photo.id, assetInstance: THIS }] }),
      ).rejects.toThrow(BadRequestException);
      await expect(assetIds()).resolves.toHaveLength(2);
    });
  });

  describe('removeAlbumMember', () => {
    it('lets a user leave', async () => {
      const { sut, album, bob, bobId, roles } = await setup(AlbumUserRole.Viewer);

      await sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: bobId, instance: PEER } });

      await expect(roles()).resolves.not.toHaveProperty(bob);
    });

    it('lets an editor remove a member of a third instance', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup();
      await addCarol();

      await sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: carolId, instance: THIRD } });

      await expect(roles()).resolves.not.toHaveProperty(carol);
    });

    it('does not let a viewer remove a member', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup(AlbumUserRole.Viewer);
      await addCarol();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: carolId, instance: THIRD } }),
      ).rejects.toThrow(BadRequestException);
      await expect(roles()).resolves.toHaveProperty(carol);
    });

    it('does not remove the owner', async () => {
      const { sut, album, dan, bobId, roles } = await setup();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: dan.id, instance: THIS } }),
      ).rejects.toThrow(new BadRequestException('Cannot remove the last album owner'));
      await expect(roles()).resolves.toHaveProperty(dan.id, AlbumUserRole.Owner);
    });

    it('refuses a member that is not known', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: randomUUID(), instance: THIRD } }),
      ).rejects.toThrow(WriteRefusedException);
    });
  });

  describe('updateAlbumMember', () => {
    it("lets an editor change a member's role", async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup();
      await addCarol();

      await sut.updateAlbumMember(PEER, album.id, {
        userId: bobId,
        member: { userId: carolId, instance: THIRD },
        role: AlbumUserRole.Editor,
      });

      await expect(roles()).resolves.toHaveProperty(carol, AlbumUserRole.Editor);
    });

    it('does not let a viewer change a role', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup(AlbumUserRole.Viewer);
      await addCarol();

      await expect(
        sut.updateAlbumMember(PEER, album.id, {
          userId: bobId,
          member: { userId: carolId, instance: THIRD },
          role: AlbumUserRole.Editor,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(roles()).resolves.toHaveProperty(carol, AlbumUserRole.Viewer);
    });

    it("does not change the owner's role", async () => {
      const { sut, album, dan, bobId, roles } = await setup();

      await expect(
        sut.updateAlbumMember(PEER, album.id, {
          userId: bobId,
          member: { userId: dan.id, instance: THIS },
          role: AlbumUserRole.Viewer,
        }),
      ).rejects.toThrow(new BadRequestException('User is owner'));
      await expect(roles()).resolves.toHaveProperty(dan.id, AlbumUserRole.Owner);
    });
  });
});
