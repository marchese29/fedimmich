import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetFileType, AssetOrder, AssetType, CacheControl } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import { GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { remoteFileName } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

const THIS = 'a.example';
const UPDATED = '2026-03-04T05:06:07.000Z';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
});

const setup = async () => {
  const remoteAlbums = new RemoteAlbumRepository();
  const sut = new PeerAssetFileService(
    db,
    remoteAlbums,
    new AlbumAssetRepository(db),
    new AssetFileRepository(db),
    LoggingRepository.create(),
  );
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: user.id });
  const grant: GrantedAccess = { holder: 'c.example', issuer: THIS, album: album.id };

  const newAsset = async (options: { inAlbum?: boolean; ownerId?: string; deletedAt?: Date } = {}) => {
    const { asset } = await ctx.newAsset({
      ownerId: options.ownerId ?? user.id,
      originalPath: `/data/upload/${randomUUID()}.JPG`,
      deletedAt: options.deletedAt,
    });
    if (options.inAlbum ?? true) {
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    }
    return asset;
  };

  const newFile = async (
    assetId: string,
    type: AssetFileType,
    isEdited = false,
    path = `/data/thumbs/${randomUUID()}.webp`,
  ) => {
    await ctx.newAssetFile({ assetId, type, isEdited, path });
    const updatedAt = await db
      .selectFrom('asset_file')
      .select('updatedAt')
      .where('assetId', '=', assetId)
      .where('type', '=', type)
      .where('isEdited', '=', isEdited)
      .executeTakeFirstOrThrow();
    return { path, name: remoteFileName(type, isEdited, path, new Date(updatedAt.updatedAt).toISOString())! };
  };

  const remoteAlbum = (home: string) =>
    db.transaction().execute((trx) =>
      upsertRemoteAlbum(trx, home, {
        remoteId: randomUUID(),
        ownerId: user.id,
        albumName: 'Trip',
        description: null,
        createdAt: new Date(UPDATED),
        updatedAt: new Date(UPDATED),
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      }),
    );

  return { sut, ctx, user, album, grant, newAsset, newFile, remoteAlbum };
};

describe(PeerAssetFileService.name, () => {
  describe('album', () => {
    it('refuses an album this instance does not have', async () => {
      const { sut, grant, newAsset } = await setup();
      const asset = await newAsset();

      await expect(sut.getFileForGrant({ ...grant, album: randomUUID() }, asset.id, 'original.jpg')).rejects.toThrow(
        NoFileException,
      );
    });

    it("refuses another home's album under a grant this instance issued", async () => {
      const { sut, ctx, grant, newAsset, remoteAlbum } = await setup();
      const albumId = await remoteAlbum('b.example');
      const asset = await newAsset({ inAlbum: false });
      await ctx.newAlbumAsset({ albumId, assetId: asset.id });

      await expect(sut.getFileForGrant({ ...grant, album: albumId }, asset.id, 'original.jpg')).rejects.toThrow(
        NoFileException,
      );
    });

    it("serves from the issuer's album, found by its ID there", async () => {
      const { sut, ctx, newAsset, remoteAlbum } = await setup();
      const albumId = await remoteAlbum('b.example');
      const { remoteId } = await db
        .withTables<{ fedimmich_remote_album: { albumId: string; remoteId: string } }>()
        .selectFrom('fedimmich_remote_album')
        .select('remoteId')
        .where('albumId', '=', albumId)
        .executeTakeFirstOrThrow();
      const asset = await newAsset({ inAlbum: false });
      await ctx.newAlbumAsset({ albumId, assetId: asset.id });

      const grant = { holder: 'c.example', issuer: 'b.example', album: remoteId };
      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).resolves.toMatchObject({
        path: asset.originalPath,
      });
      await expect(sut.getFileForGrant({ ...grant, issuer: 'x.example' }, asset.id, 'original.jpg')).rejects.toThrow(
        NoFileException,
      );
    });

    it('refuses an album ID that is not a UUID', async () => {
      const { sut, grant, newAsset } = await setup();
      const asset = await newAsset();

      await expect(sut.getFileForGrant({ ...grant, album: 'nope' }, asset.id, 'original.jpg')).rejects.toThrow(
        NoFileException,
      );
    });
  });

  describe('asset', () => {
    it('serves an asset of the album', async () => {
      const { sut, grant, newAsset } = await setup();
      const asset = await newAsset();

      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).resolves.toEqual({
        path: asset.originalPath,
        contentType: 'image/jpeg',
        cacheControl: CacheControl.None,
      });
    });

    it('refuses an asset ID that is not a UUID', async () => {
      const { sut, grant } = await setup();

      await expect(sut.getFileForGrant(grant, 'nope', 'original.jpg')).rejects.toThrow(NoFileException);
    });

    it('refuses an asset not in the album', async () => {
      const { sut, grant, newAsset } = await setup();
      const asset = await newAsset({ inAlbum: false });

      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).rejects.toThrow(NoFileException);
    });

    it('refuses a trashed asset', async () => {
      const { sut, grant, newAsset } = await setup();
      const asset = await newAsset({ deletedAt: new Date() });

      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).rejects.toThrow(NoFileException);
    });

    it('refuses an asset of a shadow user', async () => {
      const { sut, grant, newAsset } = await setup();
      const owner = await insertShadowUser(db, { instance: 'b.example', name: 'Bob' });
      const asset = await newAsset({ ownerId: owner });

      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).rejects.toThrow(NoFileException);
    });

    it('refuses an asset of a deleted album', async () => {
      const { sut, grant, album, newAsset } = await setup();
      const asset = await newAsset();
      await db.updateTable('album').set({ deletedAt: new Date() }).where('id', '=', album.id).execute();

      await expect(sut.getFileForGrant(grant, asset.id, 'original.jpg')).rejects.toThrow(NoFileException);
    });

    it('serves the video of a live photo in the album', async () => {
      const { sut, ctx, user, grant, newAsset } = await setup();
      const { asset: video } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        originalPath: `/data/upload/${randomUUID()}.MOV`,
      });
      const still = await newAsset();
      await db.updateTable('asset').set({ livePhotoVideoId: video.id }).where('id', '=', still.id).execute();

      await expect(sut.getFileForGrant(grant, video.id, 'original.mov')).resolves.toMatchObject({
        path: video.originalPath,
      });
    });

    it('refuses the video of a live photo not in the album', async () => {
      const { sut, ctx, user, grant, newAsset } = await setup();
      const { asset: video } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        originalPath: `/data/upload/${randomUUID()}.MOV`,
      });
      const still = await newAsset({ inAlbum: false });
      await db.updateTable('asset').set({ livePhotoVideoId: video.id }).where('id', '=', still.id).execute();

      await expect(sut.getFileForGrant(grant, video.id, 'original.mov')).rejects.toThrow(NoFileException);
    });
  });

  describe('file', () => {
    it.each([
      [AssetFileType.FullSize, false],
      [AssetFileType.Preview, false],
      [AssetFileType.Preview, true],
      [AssetFileType.Thumbnail, false],
      [AssetFileType.Thumbnail, true],
      [AssetFileType.Sidecar, false],
      [AssetFileType.EncodedVideo, false],
    ])('serves the %s file (edited: %s)', async (type, isEdited) => {
      const { sut, grant, newAsset, newFile } = await setup();
      const asset = await newAsset();
      await newFile(asset.id, type, !isEdited);
      const { path, name } = await newFile(asset.id, type, isEdited);

      await expect(sut.getFileForGrant(grant, asset.id, name)).resolves.toMatchObject({ path });
    });

    it('serves the current file for a name with another version and extension', async () => {
      const { sut, grant, newAsset, newFile } = await setup();
      const asset = await newAsset();
      const { path } = await newFile(asset.id, AssetFileType.Thumbnail);

      await expect(sut.getFileForGrant(grant, asset.id, 'thumbnail-1.jpeg')).resolves.toMatchObject({ path });
    });

    it('refuses a type the asset has no file of', async () => {
      const { sut, grant, newAsset, newFile } = await setup();
      const asset = await newAsset();
      await newFile(asset.id, AssetFileType.Thumbnail);

      await expect(sut.getFileForGrant(grant, asset.id, 'preview-1.jpg')).rejects.toThrow(NoFileException);
    });

    it.each(['original.png', 'nope.jpg', '..', 'thumbnail.webp'])('refuses the name %s', async (name) => {
      const { sut, grant, newAsset, newFile } = await setup();
      const asset = await newAsset();
      await newFile(asset.id, AssetFileType.Thumbnail);

      await expect(sut.getFileForGrant(grant, asset.id, name)).rejects.toThrow(NoFileException);
    });

    it('refuses a file that is on another instance', async () => {
      const { sut, grant, newAsset, newFile } = await setup();
      const asset = await newAsset();
      const { name } = await newFile(
        asset.id,
        AssetFileType.Preview,
        false,
        `fedimmich://b.example/${randomUUID()}/x.jpg`,
      );

      await expect(sut.getFileForGrant(grant, asset.id, name)).rejects.toThrow(NoFileException);
    });
  });
});
