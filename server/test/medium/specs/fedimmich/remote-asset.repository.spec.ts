import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetOrder, AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetInput, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser } from 'test/utils.js';

const OWNER = 'c.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const file = (type: AssetFileType, remoteId: string, isEdited = false) => ({
  type,
  isEdited,
  isProgressive: false,
  isTransparent: false,
  path: `fedimmich://${OWNER}/${remoteId}/${type}${isEdited ? '-edited' : ''}.jpg`,
});

const exif = {
  description: 'Beach',
  exifImageWidth: 10,
  exifImageHeight: 20,
  fileSizeInByte: 1234,
  orientation: '1',
  dateTimeOriginal: new Date('2026-01-01T00:00:00.000Z'),
  modifyDate: null,
  timeZone: 'UTC',
  latitude: 1.5,
  longitude: 2.5,
  projectionType: null,
  city: 'Paris',
  state: null,
  country: 'France',
  make: 'Canon',
  model: null,
  lensModel: null,
  fNumber: 2.8,
  focalLength: 50,
  iso: 100,
  exposureTime: '1/100',
  profileDescription: null,
  rating: 5,
  fps: null,
};

const input = (ownerId: string, overrides: Partial<RemoteAssetInput> = {}): RemoteAssetInput => {
  const remoteId = overrides.remoteId ?? randomUUID();
  return {
    instance: OWNER,
    remoteId,
    asset: {
      ownerId,
      type: AssetType.Image,
      originalPath: `fedimmich://${OWNER}/${remoteId}/original.jpg`,
      originalFileName: 'beach.jpg',
      checksum: Buffer.from(randomUUID()).subarray(0, 20),
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
      thumbhash: Buffer.from('thumbhash'),
      fileCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
      fileModifiedAt: new Date('2026-01-02T00:00:00.000Z'),
      localDateTime: new Date('2026-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
      duration: null,
      width: 10,
      height: 20,
      visibility: AssetVisibility.Timeline,
      deletedAt: null,
      status: AssetStatus.Active,
      livePhotoVideoId: null,
    },
    exif,
    files: [file(AssetFileType.Preview, remoteId), file(AssetFileType.Thumbnail, remoteId)],
    edits: [
      { sequence: 0, action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 5, height: 5 } },
      { sequence: 1, action: AssetEditAction.Rotate, parameters: { angle: 90 } },
    ],
    ...overrides,
  };
};

const setup = async () => {
  const sut = new RemoteAssetRepository();
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const ownerId = await insertShadowUser(db, { instance: OWNER, name: 'Carol' });
  const upsert = (value: RemoteAssetInput) => db.transaction().execute((trx) => sut.upsert(trx, value));

  /** Every updateId of the asset and its parts. */
  const getUpdateIds = async (assetId: string) => ({
    asset: await db.selectFrom('asset').select('updateId').where('id', '=', assetId).executeTakeFirstOrThrow(),
    exif: await db.selectFrom('asset_exif').select('updateId').where('assetId', '=', assetId).execute(),
    files: await db
      .selectFrom('asset_file')
      .select('updateId')
      .where('assetId', '=', assetId)
      .orderBy('type')
      .execute(),
    edits: await db.selectFrom('asset_edit').select(['id', 'updateId']).where('assetId', '=', assetId).execute(),
  });

  const getFiles = (assetId: string) =>
    db
      .selectFrom('asset_file')
      .select(['type', 'isEdited', 'path'])
      .where('assetId', '=', assetId)
      .orderBy('type')
      .orderBy('isEdited')
      .execute();

  const getEdits = (assetId: string) =>
    db
      .selectFrom('asset_edit')
      .select(['id', 'sequence', 'action', 'parameters'])
      .where('assetId', '=', assetId)
      .orderBy('sequence')
      .execute();

  const getAsset = (assetId: string) =>
    db.selectFrom('asset').selectAll().where('id', '=', assetId).executeTakeFirstOrThrow();

  return { sut, ctx, ownerId, upsert, getUpdateIds, getFiles, getEdits, getAsset };
};

describe(RemoteAssetRepository.name, () => {
  describe('upsert', () => {
    it('creates the asset with its EXIF, files and edits, under a local ID', async () => {
      const { sut, ownerId, upsert, getAsset, getFiles, getEdits } = await setup();
      const value = input(ownerId);

      const assetId = await upsert(value);

      expect(assetId).not.toBe(value.remoteId);
      await expect(sut.find(db, OWNER, value.remoteId)).resolves.toBe(assetId);
      expect(await getAsset(assetId)).toMatchObject({
        ...value.asset,
        isEdited: true,
        libraryId: null,
      });
      expect(
        await db.selectFrom('asset_exif').selectAll().where('assetId', '=', assetId).executeTakeFirstOrThrow(),
      ).toMatchObject(exif);
      expect(await getFiles(assetId)).toEqual(
        value.files.map(({ type, isEdited, path }) => ({ type, isEdited, path })),
      );
      expect(await getEdits(assetId)).toEqual(value.edits.map((edit) => ({ ...edit, id: expect.any(String) })));
    });

    it('keeps every updateId when nothing changed', async () => {
      const { ownerId, upsert, getUpdateIds } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const before = await getUpdateIds(assetId);

      await upsert({ ...value, edits: value.edits.toReversed() });

      expect(await getUpdateIds(assetId)).toEqual(before);
    });

    it('writes a changed asset and EXIF', async () => {
      const { ownerId, upsert, getAsset } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const deletedAt = new Date('2026-02-01T00:00:00.000Z');

      await upsert({
        ...value,
        asset: { ...value.asset, deletedAt, status: AssetStatus.Trashed },
        exif: { ...exif, city: 'Lyon' },
      });

      expect(await getAsset(assetId)).toMatchObject({ deletedAt, status: AssetStatus.Trashed });
      expect(
        await db.selectFrom('asset_exif').select('city').where('assetId', '=', assetId).executeTakeFirstOrThrow(),
      ).toEqual({ city: 'Lyon' });
    });

    it('removes the EXIF when the line has none', async () => {
      const { ownerId, upsert } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);

      await upsert({ ...value, exif: null });

      expect(await db.selectFrom('asset_exif').select('assetId').where('assetId', '=', assetId).execute()).toEqual([]);
    });

    it('adds, changes and removes files, and leaves an unchanged one alone', async () => {
      const { ownerId, upsert, getFiles } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const thumbnail = await db
        .selectFrom('asset_file')
        .select('updateId')
        .where('assetId', '=', assetId)
        .where('type', '=', AssetFileType.Thumbnail)
        .executeTakeFirstOrThrow();

      const preview = {
        ...file(AssetFileType.Preview, value.remoteId),
        path: value.files[0].path.replace('.jpg', '.webp'),
      };
      const edited = file(AssetFileType.Thumbnail, value.remoteId, true);
      await upsert({ ...value, files: [preview, value.files[1], edited] });

      expect(await getFiles(assetId)).toEqual(
        [preview, value.files[1], edited].map(({ type, isEdited, path }) => ({ type, isEdited, path })),
      );
      await upsert({ ...value, files: [value.files[1]] });
      expect(await getFiles(assetId)).toHaveLength(1);
      expect(
        await db
          .selectFrom('asset_file')
          .select('updateId')
          .where('assetId', '=', assetId)
          .where('type', '=', AssetFileType.Thumbnail)
          .executeTakeFirstOrThrow(),
      ).toEqual(thumbnail);
    });

    it('replaces changed edits, and clears isEdited when there are none', async () => {
      const { ownerId, upsert, getEdits, getAsset } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const before = await getEdits(assetId);

      await upsert({ ...value, edits: [{ ...value.edits[1], parameters: { angle: 180 } }] });
      const after = await getEdits(assetId);
      expect(after).toEqual([
        { id: expect.any(String), sequence: 1, action: AssetEditAction.Rotate, parameters: { angle: 180 } },
      ]);
      expect(before.map(({ id }) => id)).not.toContain(after[0].id);

      await upsert({ ...value, edits: [] });
      expect(await getEdits(assetId)).toEqual([]);
      expect(await getAsset(assetId)).toMatchObject({ isEdited: false });
    });

    it('keeps the same remote ID from two instances apart', async () => {
      const { ownerId, upsert } = await setup();
      const value = input(ownerId);

      const first = await upsert(value);
      const second = await upsert({
        ...value,
        instance: 'd.example',
        asset: { ...value.asset, checksum: Buffer.alloc(20, 7) },
      });

      expect(second).not.toBe(first);
    });

    it('refuses to run outside a transaction', async () => {
      const { sut, ownerId } = await setup();
      await expect(sut.upsert(db, input(ownerId))).rejects.toThrow('inside a transaction');
    });
  });

  describe('isLocal', () => {
    it('is true for a local asset, and false for a remote or unknown one', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const remote = await upsert(input(ownerId));

      await expect(sut.isLocal(db, asset.id)).resolves.toBe(true);
      await expect(sut.isLocal(db, remote)).resolves.toBe(false);
      await expect(sut.isLocal(db, randomUUID())).resolves.toBe(false);
    });
  });

  describe('getHolders', () => {
    it('returns the home of each album holding the asset or its still, null for a local album', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const video = await upsert(input(ownerId, { asset: { ...input(ownerId).asset, type: AssetType.Video } }));
      const stillValue = input(ownerId);
      const still = await upsert({ ...stillValue, asset: { ...stillValue.asset, livePhotoVideoId: video } });
      const { user } = await ctx.newUser();
      const { album: local } = await ctx.newAlbum({ ownerId: user.id });
      const remote = await db.transaction().execute((trx) =>
        new RemoteAlbumRepository().upsert(trx, 'b.example', {
          remoteId: randomUUID(),
          albumName: 'Trip',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
      );
      await expect(sut.getHolders(db, video)).resolves.toEqual([]);

      await db.transaction().execute((trx) => sut.link(trx, remote, still));
      await db.transaction().execute((trx) => sut.link(trx, remote, still));
      await ctx.newAlbumAsset({ albumId: local.id, assetId: video });

      const holders = await sut.getHolders(db, video);
      expect(holders).toHaveLength(2);
      expect(holders).toEqual(expect.arrayContaining(['b.example', null]));
      await expect(sut.getHolders(db, still)).resolves.toEqual(['b.example']);
    });
  });

  describe('hasChecksum', () => {
    it("finds another of the owner's assets with the checksum", async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const { checksum } = value.asset;
      const { user } = await ctx.newUser();

      await expect(sut.hasChecksum(db, ownerId, checksum)).resolves.toBe(true);
      await expect(sut.hasChecksum(db, ownerId, checksum, assetId)).resolves.toBe(false);
      await expect(sut.hasChecksum(db, user.id, checksum)).resolves.toBe(false);
    });
  });
});
