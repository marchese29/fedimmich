import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetOrder, AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { RemoteAssetInput, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, upsertRemoteAlbum, upsertRemoteAsset } from 'test/utils.js';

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

const input = (ownerId: string): RemoteAssetInput => {
  const remoteId = randomUUID();
  return {
    instance: OWNER,
    remoteId,
    row: {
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
  };
};

const setup = async () => {
  const sut = new RemoteAssetRepository();
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const ownerId = await insertShadowUser(db, { instance: OWNER, name: 'Carol' });
  const write = (value: RemoteAssetInput) => db.transaction().execute((trx) => upsertRemoteAsset(trx, value));
  const upsert = async (value: RemoteAssetInput) => {
    const { localId } = await write(value);
    return localId;
  };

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

  return { sut, ctx, ownerId, write, upsert, getUpdateIds, getFiles, getEdits, getAsset };
};

const getRow = (remoteId: string) =>
  db
    .withTables<{ fedimmich_remote_asset: { assetId: string; remoteId: string; deletedAt: Date | null } }>()
    .selectFrom('fedimmich_remote_asset')
    .select(['assetId', 'deletedAt'])
    .where('remoteId', '=', remoteId)
    .execute();

describe(RemoteAssetRepository.name, () => {
  describe('create and update', () => {
    it('creates the asset with its EXIF, files and edits, under a local ID', async () => {
      const { sut, ownerId, upsert, getAsset, getFiles, getEdits } = await setup();
      const value = input(ownerId);

      const assetId = await upsert(value);

      expect(assetId).not.toBe(value.remoteId);
      await expect(sut.find(db, OWNER, value.remoteId)).resolves.toMatchObject({ assetId });
      expect(await getAsset(assetId)).toMatchObject({
        ...value.row,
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
      const { ownerId, write, upsert, getUpdateIds } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const before = await getUpdateIds(assetId);

      const result = await write({ ...value, row: { ...value.row, checksum: Buffer.from(value.row.checksum) } });

      expect(result).toEqual({ localId: assetId, stalePaths: [] });
      expect(await getUpdateIds(assetId)).toEqual(before);
    });

    it('returns no stale paths for a new asset', async () => {
      const { ownerId, write } = await setup();

      await expect(write(input(ownerId))).resolves.toEqual({ localId: expect.any(String), stalePaths: [] });
    });

    it('writes a changed asset and EXIF', async () => {
      const { ownerId, upsert, getAsset } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const deletedAt = new Date('2026-02-01T00:00:00.000Z');

      await upsert({
        ...value,
        row: { ...value.row, deletedAt, status: AssetStatus.Trashed },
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

    it("replaces the files with the line's, and returns the replaced and dropped paths as stale", async () => {
      const { ownerId, upsert, write, getFiles } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const preview = { ...value.files[0], path: `fedimmich://${OWNER}/${value.remoteId}/preview.webp` };
      const edited = file(AssetFileType.Thumbnail, value.remoteId, true);

      const { stalePaths } = await write({ ...value, files: [preview, edited] });

      expect(await getFiles(assetId)).toEqual(
        [preview, edited].map(({ type, isEdited, path }) => ({ type, isEdited, path })),
      );
      expect(stalePaths.toSorted()).toEqual(value.files.map(({ path }) => path).toSorted());
    });

    it('keeps a path that the new line still has out of the stale paths', async () => {
      const { ownerId, upsert, write } = await setup();
      const value = input(ownerId);
      await upsert(value);

      const { stalePaths } = await write({ ...value, files: [value.files[0]] });

      expect(stalePaths).toEqual([value.files[1].path]);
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
        row: { ...value.row, checksum: Buffer.alloc(20, 7) },
      });

      expect(second).not.toBe(first);
    });

    it('refuses to run outside a transaction', async () => {
      const { sut, ownerId } = await setup();
      await expect(sut.create(db, input(ownerId))).rejects.toThrow('inside a transaction');
    });
  });

  describe('localIdsOf', () => {
    it('answers the local IDs of the refs this instance has', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const value = input(ownerId);
      const remote = await upsert(value);

      const remoteOrigin = { assetInstance: OWNER, assetId: value.remoteId };
      const ownOrigin = { assetInstance: 'a.example', assetId: asset.id };
      const unknown = { assetInstance: OWNER, assetId: randomUUID() };
      // A remote asset is not one of this instance's, even under its local ID.
      const remoteAsOwn = { assetInstance: 'a.example', assetId: remote };
      const otherInstance = { assetInstance: 'b.example', assetId: value.remoteId };

      const localIds = await sut.localIdsOf(db, [remoteOrigin, unknown, ownOrigin, remoteAsOwn, otherInstance]);

      expect(localIds.get(remoteOrigin)).toBe(remote);
      expect(localIds.get(ownOrigin)).toBe(asset.id);
      expect(localIds.get(unknown)).toBeUndefined();
      expect(localIds.get(remoteAsOwn)).toBeUndefined();
      expect(localIds.get(otherInstance)).toBeUndefined();
      expect(localIds.ids().toSorted()).toEqual([remote, asset.id].toSorted());

      const only = await sut.localIdsOf(db, [remoteOrigin]);
      expect(only.get(remoteOrigin)).toBe(remote);
      expect(only.ids()).toEqual([remote]);
      const ownOnly = await sut.localIdsOf(db, [ownOrigin]);
      expect(ownOnly.ids()).toEqual([asset.id]);

      const duplicates = await sut.localIdsOf(db, [remoteOrigin, remoteOrigin, ownOrigin, ownOrigin]);
      expect(duplicates.ids().toSorted()).toEqual([remote, asset.id].toSorted());

      const empty = await sut.localIdsOf(db, []);
      expect(empty.ids()).toEqual([]);
      expect(empty.get(remoteOrigin)).toBeUndefined();
      vi.unstubAllEnvs();
    });
  });

  describe('originsOf', () => {
    it('answers the origin of each asset by local ID, a local asset as this instance', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const value = input(ownerId);
      const remote = await upsert(value);

      await expect(sut.originsOf(db, [asset.id, remote])).resolves.toEqual(
        new Map([
          [asset.id, { assetId: asset.id, assetInstance: 'a.example' }],
          [remote, { assetId: value.remoteId, assetInstance: OWNER }],
        ]),
      );
      await expect(sut.originsOf(db, [])).resolves.toEqual(new Map());
      vi.unstubAllEnvs();
    });

    it('leaves out an ID that names no asset', async () => {
      const { sut, ctx } = await setup();
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const unknown = randomUUID();

      const origins = await sut.originsOf(db, [unknown, asset.id]);

      expect(origins.keys().toArray()).toEqual([asset.id]);
      vi.unstubAllEnvs();
    });

    it('never calls a remote asset local', async () => {
      const { sut, ctx, ownerId } = await setup();
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: `fedimmich://${OWNER}/${randomUUID()}/original.jpg`,
      });

      await expect(sut.originsOf(db, [asset.id])).resolves.toEqual(new Map());
      vi.unstubAllEnvs();
    });
  });

  describe('getAlbumHomes', () => {
    it('returns the home of each album containing the asset or its still, null for a local album', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const videoValue = input(ownerId);
      const video = await upsert({ ...videoValue, row: { ...videoValue.row, type: AssetType.Video } });
      const stillValue = input(ownerId);
      const still = await upsert({ ...stillValue, row: { ...stillValue.row, livePhotoVideoId: video } });
      const { user } = await ctx.newUser();
      const { album: local } = await ctx.newAlbum({ ownerId: user.id });
      const remote = await db.transaction().execute((trx) =>
        upsertRemoteAlbum(trx, 'b.example', {
          remoteId: randomUUID(),
          ownerId: user.id,
          albumName: 'Trip',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
      );
      await expect(sut.getAlbumHomes(db, video)).resolves.toEqual([]);

      await db.transaction().execute((trx) => sut.link(trx, remote, [still]));
      await db.transaction().execute((trx) => sut.link(trx, remote, [still]));
      await ctx.newAlbumAsset({ albumId: local.id, assetId: video });

      const homes = await sut.getAlbumHomes(db, video);
      expect(homes).toHaveLength(2);
      expect(homes).toEqual(expect.arrayContaining(['b.example', null]));
      await expect(sut.getAlbumHomes(db, still)).resolves.toEqual(['b.example']);
    });
  });

  describe('findForFetch', () => {
    it('finds the original and checksum by the ID on the instance', async () => {
      const { sut, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const localId = await upsert(value);

      await expect(sut.findForFetch(db, OWNER, value.remoteId)).resolves.toEqual({
        localId,
        originalPath: value.row.originalPath,
        checksum: value.row.checksum,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
      });
      await expect(sut.findForFetch(db, 'b.example', value.remoteId)).resolves.toBeUndefined();
      await expect(sut.findForFetch(db, OWNER, randomUUID())).resolves.toBeUndefined();
    });
  });

  describe('getAlbumsForFetch', () => {
    it('returns each album holding the asset or its still, local albums first, then by home and album ID', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const videoValue = input(ownerId);
      const video = await upsert({ ...videoValue, row: { ...videoValue.row, type: AssetType.Video } });
      const stillValue = input(ownerId);
      const still = await upsert({ ...stillValue, row: { ...stillValue.row, livePhotoVideoId: video } });
      const { user } = await ctx.newUser();
      const { album: local } = await ctx.newAlbum({ ownerId: user.id });
      const remoteAlbum = async (home: string) => {
        const remoteId = randomUUID();
        const albumId = await db.transaction().execute((trx) =>
          upsertRemoteAlbum(trx, home, {
            remoteId,
            ownerId: user.id,
            albumName: 'Trip',
            description: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            albumThumbnailAssetId: null,
            isActivityEnabled: true,
            order: AssetOrder.Desc,
          }),
        );
        return { albumId, home, remoteId };
      };
      const first = await remoteAlbum('b.example');
      const second = await remoteAlbum('d.example');
      await expect(sut.getAlbumsForFetch(db, video)).resolves.toEqual([]);

      await ctx.newAlbumAsset({ albumId: local.id, assetId: still });
      await db.transaction().execute((trx) => sut.link(trx, first.albumId, [video]));
      await db.transaction().execute((trx) => sut.link(trx, first.albumId, [still]));
      await db.transaction().execute((trx) => sut.link(trx, second.albumId, [still]));

      const remote = [first, second]
        .toSorted((a, b) => a.home.localeCompare(b.home) || a.albumId.localeCompare(b.albumId))
        .map(({ home, remoteId }) => ({ home, idAtHome: remoteId }));
      await expect(sut.getAlbumsForFetch(db, video)).resolves.toEqual([{ home: null, idAtHome: local.id }, ...remote]);
      await expect(sut.getAlbumsForFetch(db, still)).resolves.toEqual([{ home: null, idAtHome: local.id }, ...remote]);
    });
  });

  describe('hasChecksum', () => {
    it("finds another of the owner's assets with the checksum", async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const { checksum } = value.row;
      const { user } = await ctx.newUser();

      await expect(sut.hasChecksum(db, ownerId, checksum)).resolves.toBe(true);
      await expect(sut.hasChecksum(db, ownerId, checksum, assetId)).resolves.toBe(false);
      await expect(sut.hasChecksum(db, user.id, checksum)).resolves.toBe(false);
    });
  });

  describe('deleteAll', () => {
    it('keeps the origin row of a deleted asset, marked deleted', async () => {
      const { sut, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);

      await sut.deleteAll(db, [assetId]);

      await expect(db.selectFrom('asset').select('id').where('id', '=', assetId).execute()).resolves.toEqual([]);
      await expect(getRow(value.remoteId)).resolves.toEqual([{ assetId, deletedAt: expect.any(Date) }]);
    });

    it('leaves a deleted asset out of find, localIdsOf and the sweep of unlinked assets', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const { sut, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const origin = { assetInstance: OWNER, assetId: value.remoteId };
      const assetId = await upsert(value);
      await expect(sut.getUnlinkedOfUnlisted(db, [], 1000)).resolves.toContain(assetId);

      await sut.deleteAll(db, [assetId]);

      await expect(sut.find(db, OWNER, value.remoteId)).resolves.toBeUndefined();
      const localIds = await sut.localIdsOf(db, [origin]);
      expect(localIds.get(origin)).toBeUndefined();
      await expect(sut.getUnlinkedOfUnlisted(db, [], 1000)).resolves.not.toContain(assetId);
      vi.unstubAllEnvs();
    });

    it('lets the same remote ID create a new asset, and keeps the old row', async () => {
      const { sut, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const first = await upsert(value);
      await sut.deleteAll(db, [first]);

      const second = await upsert(value);

      expect(second).not.toBe(first);
      await expect(sut.find(db, OWNER, value.remoteId)).resolves.toMatchObject({ assetId: second });
      const rows = await getRow(value.remoteId);
      expect(rows.map(({ assetId }) => assetId).toSorted()).toEqual([first, second].toSorted());
    });

    it('marks a row once, and ignores an asset that has no row', async () => {
      const { sut, ctx, ownerId, upsert } = await setup();
      const value = input(ownerId);
      const assetId = await upsert(value);
      const { user } = await ctx.newUser();
      const { asset: local } = await ctx.newAsset({ ownerId: user.id });
      await sut.deleteAll(db, [assetId]);
      const marked = await getRow(value.remoteId);

      await sut.deleteAll(db, [assetId, local.id]);

      await expect(getRow(value.remoteId)).resolves.toEqual(marked);
      await expect(db.selectFrom('asset').select('id').where('id', '=', local.id).execute()).resolves.toEqual([]);
      await expect(
        db
          .withTables<{ fedimmich_remote_asset: { assetId: string } }>()
          .selectFrom('fedimmich_remote_asset')
          .select('assetId')
          .where('assetId', '=', local.id)
          .execute(),
      ).resolves.toEqual([]);
    });
  });
});
