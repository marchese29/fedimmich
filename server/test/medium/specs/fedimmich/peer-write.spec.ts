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
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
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
    real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
    mock: [LoggingRepository],
  });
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
  const carol = await insertShadowUser(db, { instance: THIRD, name: 'Carol' });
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

  return { sut, ctx, album, dan, bob, bobId, photo, remote, remoteId, read };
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

    it('refuses a cover that is not held', async () => {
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
});
