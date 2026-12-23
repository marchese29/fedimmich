import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetOrder, AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { AssetLine, LinkLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, newQueryCounter, upsertRemoteAlbum } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const OTHER = 'c.example';
const THIRD = 'd.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${PEER},${OTHER},${THIRD}`);
});

const checksum = () => Buffer.from(randomUUID()).subarray(0, 20).toString('base64');

/** A line for an asset of `ownerInstance`, with paths at that instance. */
const assetLine = (ownerInstance: string, ownerId: string, overrides: Partial<AssetLine> = {}): AssetLine => {
  const id = overrides.id ?? randomUUID();
  const at = (file: string) => `fedimmich://${ownerInstance}/${id}/${file}`;
  return {
    id,
    ownerId,
    ownerInstance,
    type: AssetType.Image,
    originalPath: at('original.jpg'),
    originalFileName: 'beach.jpg',
    checksum: checksum(),
    checksumAlgorithm: ChecksumAlgorithm.sha1File,
    thumbhash: Buffer.from('thumbhash').toString('base64'),
    fileCreatedAt: '2026-01-01T00:00:00.000Z',
    fileModifiedAt: '2026-01-02T00:00:00.000Z',
    localDateTime: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-03T00:00:00.000Z',
    duration: null,
    width: 10,
    height: 20,
    visibility: AssetVisibility.Timeline,
    deletedAt: null,
    livePhotoVideoId: null,
    isEdited: true,
    files: [
      {
        type: AssetFileType.Preview,
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
        path: at('preview.jpg'),
      },
    ],
    exif: {
      description: 'Beach',
      exifImageWidth: 10,
      exifImageHeight: 20,
      fileSizeInByte: 1234,
      orientation: '1',
      dateTimeOriginal: '2026-01-01T00:00:00.000Z',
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
    },
    edits: [{ id: randomUUID(), sequence: 0, action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
    ...overrides,
  };
};

const setup = () => {
  const remoteAlbums = new RemoteAlbumRepository();
  const remoteAssets = new RemoteAssetRepository();
  const sut = new PeerAssetHandlers(
    remoteAlbums,
    remoteAssets,
    new ShadowUserRepository(db),
    LoggingRepository.create(),
  );
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });

  const asset = (line: AssetLine, peer = PEER) => db.transaction().execute((trx) => sut.asset.apply(trx, peer, [line]));
  const link = (line: LinkLine, peer = PEER) => db.transaction().execute((trx) => sut.link.apply(trx, peer, [line]));
  const linkDelete = (line: LinkLine, peer = PEER) =>
    db.transaction().execute((trx) => sut.linkDelete.apply(trx, peer, [line]));
  const find = async (line: AssetLine) => {
    const asset = await remoteAssets.find(db, line.ownerInstance, line.id);
    return asset?.assetId;
  };
  const getAsset = async (line: AssetLine) =>
    db
      .selectFrom('asset')
      .selectAll()
      .where('id', '=', (await find(line))!)
      .executeTakeFirstOrThrow();

  /** A shadow user of `instance`, with its local and remote IDs. */
  const newOwner = async (instance: string) => {
    const remoteId = randomUUID();
    const userId = await insertShadowUser(db, { instance, remoteId, name: 'Carol' });
    return { userId, remoteId };
  };

  /** A known album whose home is `home`, and its ID there. */
  const newAlbum = async (home = PEER) => {
    const remoteId = randomUUID();
    const ownerId = await insertShadowUser(db, { instance: home, name: 'Bob' });
    const albumId = await db.transaction().execute((trx) =>
      upsertRemoteAlbum(trx, home, {
        remoteId,
        ownerId,
        albumName: 'Trip',
        description: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      }),
    );
    return { albumId, remoteId };
  };

  /** An asset of a shadow user of `instance`, applied from that instance. */
  const newAsset = async (instance: string, overrides: Partial<AssetLine> = {}) => {
    const owner = await newOwner(instance);
    const line = assetLine(instance, owner.remoteId, overrides);
    await asset(line, instance);
    return { line, owner, assetId: (await find(line))! };
  };

  const getLinks = (albumId: string) =>
    db.selectFrom('album_asset').select('assetId').where('albumId', '=', albumId).execute();

  return { ctx, sut, asset, link, linkDelete, find, getAsset, newOwner, newAlbum, newAsset, getLinks };
};

const exists = async (id: string) => {
  const rows = await db.selectFrom('asset').select('id').where('id', '=', id).execute();
  return rows.length === 1;
};

const deleteAssets = (sut: PeerAssetHandlers, ids: string[]) =>
  db.transaction().execute((trx) =>
    sut.assetDelete.apply(
      trx,
      PEER,
      ids.map((assetId) => ({ assetId })),
    ),
  );

describe(PeerAssetHandlers.name, () => {
  describe('asset', () => {
    it("creates an asset of the peer's user, with its EXIF, files and edits", async () => {
      const { asset, getAsset, newOwner } = setup();
      const owner = await newOwner(PEER);
      const line = assetLine(PEER, owner.remoteId, { deletedAt: '2026-02-01T00:00:00.000Z' });

      await asset(line);

      const row = await getAsset(line);
      expect(row).toMatchObject({
        ownerId: owner.userId,
        originalPath: line.originalPath,
        checksum: Buffer.from(line.checksum, 'base64'),
        thumbhash: Buffer.from(line.thumbhash!, 'base64'),
        deletedAt: new Date(line.deletedAt!),
        status: AssetStatus.Trashed,
        isEdited: true,
      });
      expect(
        await db.selectFrom('asset_exif').select(['city', 'dateTimeOriginal']).where('assetId', '=', row.id).execute(),
      ).toEqual([{ city: 'Paris', dateTimeOriginal: new Date('2026-01-01T00:00:00.000Z') }]);
      expect(await db.selectFrom('asset_file').select('path').where('assetId', '=', row.id).execute()).toEqual([
        { path: line.files[0].path },
      ]);
      const edits = await db
        .selectFrom('asset_edit')
        .select(['id', 'parameters'])
        .where('assetId', '=', row.id)
        .execute();
      expect(edits).toEqual([{ id: expect.any(String), parameters: { angle: 90 } }]);
      expect(edits[0].id).not.toBe(line.edits[0].id);
    });

    it("never writes a local user's asset", async () => {
      const { ctx, asset } = setup();
      const { user } = await ctx.newUser();
      const { asset: local } = await ctx.newAsset({ ownerId: user.id });

      await asset(assetLine(THIS, user.id, { id: local.id, originalFileName: 'changed.jpg' }));

      expect(
        await db.selectFrom('asset').select('originalFileName').where('id', '=', local.id).executeTakeFirst(),
      ).toEqual({
        originalFileName: local.originalFileName,
      });
    });

    it('skips an asset whose owner is not known', async () => {
      const { asset, find } = setup();
      const line = assetLine(PEER, randomUUID());

      await asset(line);

      await expect(find(line)).resolves.toBeUndefined();
    });

    it.each([
      ['an original', (line: AssetLine) => ({ originalPath: `fedimmich://${OTHER}/${line.id}/original.jpg` })],
      [
        'a file',
        (line: AssetLine) => ({ files: [{ ...line.files[0], path: `fedimmich://${OTHER}/${line.id}/preview.jpg` }] }),
      ],
      ['an original of another asset', () => ({ originalPath: `fedimmich://${PEER}/${randomUUID()}/original.jpg` })],
    ])('skips an asset with %s at another place', async (_, change) => {
      const { asset, find, newOwner } = setup();
      const owner = await newOwner(PEER);
      const line = assetLine(PEER, owner.remoteId);

      await asset({ ...line, ...change(line) });

      await expect(find(line)).resolves.toBeUndefined();
    });

    it("applies a change from the owner's instance, while another home's album holds it", async () => {
      const { asset, getAsset, newAsset, newAlbum } = setup();
      const { line, assetId } = await newAsset(OTHER);
      const { albumId } = await newAlbum(PEER);
      await db.transaction().execute((trx) => new RemoteAssetRepository().link(trx, albumId, [assetId]));

      await asset({ ...line, originalFileName: 'renamed.jpg' }, OTHER);

      expect(await getAsset(line)).toMatchObject({ originalFileName: 'renamed.jpg' });
    });

    it('applies a change from the home of an album holding it', async () => {
      const { asset, getAsset, newAsset, newAlbum } = setup();
      const { line, assetId } = await newAsset(OTHER);
      const { albumId } = await newAlbum(PEER);
      await db.transaction().execute((trx) => new RemoteAssetRepository().link(trx, albumId, [assetId]));

      await asset({ ...line, originalFileName: 'renamed.jpg' }, PEER);

      expect(await getAsset(line)).toMatchObject({ originalFileName: 'renamed.jpg' });
    });

    it('skips a change from an instance that neither owns it nor holds it in an album', async () => {
      const { asset, getAsset, newAsset, newAlbum } = setup();
      const { line, assetId } = await newAsset(OTHER);
      const { albumId } = await newAlbum(THIRD);
      await db.transaction().execute((trx) => new RemoteAssetRepository().link(trx, albumId, [assetId]));

      await asset({ ...line, originalFileName: 'renamed.jpg' }, PEER);

      expect(await getAsset(line)).toMatchObject({ originalFileName: 'beach.jpg' });
    });

    it('applies a change from any peer when no album holds it', async () => {
      const { asset, getAsset, newAsset } = setup();
      const { line } = await newAsset(OTHER);

      await asset({ ...line, originalFileName: 'renamed.jpg' }, PEER);

      expect(await getAsset(line)).toMatchObject({ originalFileName: 'renamed.jpg' });
    });

    it('skips a second asset of the owner with the same checksum', async () => {
      const { asset, find, newAsset } = setup();
      const { line: first } = await newAsset(PEER);
      const second = assetLine(PEER, first.ownerId, { checksum: first.checksum });

      await asset(second);

      await expect(find(second)).resolves.toBeUndefined();
    });

    it('links a still to its video half, or to none when the video is not known', async () => {
      const { asset, getAsset, newAsset } = setup();
      const { line: video, assetId: videoId } = await newAsset(PEER, {
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const still = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      const orphan = assetLine(PEER, video.ownerId, { livePhotoVideoId: randomUUID() });

      await asset(still);
      await asset(orphan);

      expect(await getAsset(still)).toMatchObject({ livePhotoVideoId: videoId });
      expect(await getAsset(orphan)).toMatchObject({ livePhotoVideoId: null });
    });

    it("applies a change to a video half from the home of its still's album", async () => {
      const { asset, find, getAsset, newAsset, newAlbum } = setup();
      const { line: video, assetId: videoId } = await newAsset(OTHER, {
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const still = assetLine(OTHER, video.ownerId, { livePhotoVideoId: video.id });
      await asset(still, OTHER);
      const stillId = (await find(still))!;
      const { albumId } = await newAlbum(PEER);
      await db.transaction().execute((trx) => new RemoteAssetRepository().link(trx, albumId, [stillId]));

      await asset({ ...video, duration: 3 }, PEER);
      await asset({ ...video, duration: 4 }, THIRD);

      expect(await getAsset(video)).toMatchObject({ id: videoId, duration: 3 });
    });

    it('keeps every updateId when the line is unchanged', async () => {
      const { asset, newAsset } = setup();
      const { line, assetId } = await newAsset(PEER);
      const updateIds = async () => [
        await db.selectFrom('asset').select('updateId').where('id', '=', assetId).execute(),
        await db.selectFrom('asset_exif').select('updateId').where('assetId', '=', assetId).execute(),
        await db.selectFrom('asset_file').select('updateId').where('assetId', '=', assetId).execute(),
        await db.selectFrom('asset_edit').select('updateId').where('assetId', '=', assetId).execute(),
      ];
      const before = await updateIds();

      await asset(line);

      expect(await updateIds()).toEqual(before);
    });

    it('asks to evict the old URI of a renamed file', async () => {
      const { asset, newAsset } = setup();
      const { line } = await newAsset(PEER);
      const preview = { ...line.files[0], path: `fedimmich://${PEER}/${line.id}/preview-1796500000000.jpg` };

      await expect(asset({ ...line, files: [preview] })).resolves.toEqual([
        { type: 'evict', paths: [line.files[0].path] },
      ]);
    });

    it('asks to evict the URI of a dropped file', async () => {
      const { asset, newAsset } = setup();
      const { line } = await newAsset(PEER);

      await expect(asset({ ...line, files: [] })).resolves.toEqual([{ type: 'evict', paths: [line.files[0].path] }]);
    });

    it('asks for nothing for an unchanged line, or a change that keeps the files', async () => {
      const { asset, newAsset } = setup();
      const { line } = await newAsset(PEER);

      await expect(asset(line)).resolves.toEqual([]);
      await expect(asset({ ...line, originalFileName: 'renamed.jpg' })).resolves.toEqual([]);
    });
  });

  describe('assetDelete', () => {
    it('deletes the asset with its links in two albums and its video half, and returns the paths to evict', async () => {
      const { sut, asset, find, link, newAlbum, newAsset } = setup();
      const { line: video, assetId: videoId } = await newAsset(PEER, {
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const still = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      await asset(still);
      const stillId = (await find(still))!;
      const a = await newAlbum();
      const b = await newAlbum();
      await link({ albumId: a.remoteId, assetId: still.id, assetInstance: PEER });
      await link({ albumId: b.remoteId, assetId: still.id, assetInstance: PEER });

      const effects = await deleteAssets(sut, [still.id]);

      expect(effects).toEqual([
        {
          type: 'evict',
          paths: expect.arrayContaining([
            still.originalPath,
            still.files[0].path,
            video.originalPath,
            video.files[0].path,
          ]),
        },
      ]);
      expect(await exists(stillId)).toBe(false);
      expect(await exists(videoId)).toBe(false);
      expect(
        await db.selectFrom('album_asset').select('assetId').where('albumId', 'in', [a.albumId, b.albumId]).execute(),
      ).toEqual([]);
    });

    it('keeps a video half that another asset still uses', async () => {
      const { sut, asset, find, newAsset } = setup();
      const { line: video, assetId: videoId } = await newAsset(PEER, {
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const first = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      const second = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      await asset(first);
      await asset(second);

      await deleteAssets(sut, [first.id]);

      expect(await exists(videoId)).toBe(true);
      expect(await exists((await find(second))!)).toBe(true);
    });

    it('deletes a video half used only by the assets deleted with it', async () => {
      const { sut, asset, newAsset } = setup();
      const { line: video, assetId: videoId } = await newAsset(PEER, {
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const first = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      const second = assetLine(PEER, video.ownerId, { livePhotoVideoId: video.id });
      await asset(first);
      await asset(second);

      await deleteAssets(sut, [first.id, second.id]);

      expect(await exists(videoId)).toBe(false);
    });

    it('skips an ID not known, and returns nothing to evict', async () => {
      const { sut, newAsset } = setup();
      const { assetId } = await newAsset(PEER);

      const effects = await deleteAssets(sut, [randomUUID()]);

      expect(effects).toEqual([]);
      expect(await exists(assetId)).toBe(true);
    });

    it('creates a new asset when an asset line for the deleted remote ID arrives again', async () => {
      const { sut, asset, find, newAsset } = setup();
      const { line, assetId } = await newAsset(PEER);
      await deleteAssets(sut, [line.id]);

      await asset(line);

      const created = (await find(line))!;
      expect(created).not.toBe(assetId);
      expect(await exists(created)).toBe(true);
      expect(await exists(assetId)).toBe(false);
    });

    it("skips the asset of another instance's user", async () => {
      const { sut, newAsset } = setup();
      const { line, assetId } = await newAsset(OTHER);

      const effects = await deleteAssets(sut, [line.id]);

      expect(effects).toEqual([]);
      expect(await exists(assetId)).toBe(true);
    });

    it('costs the same number of queries for 1000 lines as for 10', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();

      const applyDeletes = async (count: number) => {
        const remoteIds: string[] = [];
        const localIds: string[] = [];
        for (let i = 0; i < count; i++) {
          const { asset: video } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
          const { asset } = await ctx.newAsset({ ownerId: user.id, livePhotoVideoId: video.id });
          const remoteId = randomUUID();
          await db
            .withTables<{ fedimmich_remote_asset: Record<string, string> }>()
            .insertInto('fedimmich_remote_asset')
            .values({ assetId: asset.id, instance: PEER, remoteId, lineHash: '' })
            .execute();
          localIds.push(asset.id, video.id);
          remoteIds.push(remoteId);
        }
        const counter = newQueryCounter();
        await db
          .withPlugin(counter.plugin)
          .transaction()
          .execute((trx) =>
            sut.assetDelete.apply(
              trx,
              PEER,
              remoteIds.map((assetId) => ({ assetId })),
            ),
          );
        expect(await db.selectFrom('asset').select('id').where('id', 'in', localIds).execute()).toEqual([]);
        return counter.count();
      };

      const small = await applyDeletes(10);
      const large = await applyDeletes(1000);

      expect(large).toBe(small);
    }, 120_000);
  });

  describe('link', () => {
    it('links a remote asset and a local asset', async () => {
      const { ctx, link, newAlbum, newAsset, getLinks } = setup();
      const { albumId, remoteId } = await newAlbum();
      const { line, assetId } = await newAsset(OTHER);
      const { user } = await ctx.newUser();
      const { asset: local } = await ctx.newAsset({ ownerId: user.id });

      await link({ albumId: remoteId, assetId: line.id, assetInstance: OTHER });
      await link({ albumId: remoteId, assetId: local.id, assetInstance: THIS });
      await link({ albumId: remoteId, assetId: local.id, assetInstance: THIS });

      const links = await getLinks(albumId);
      expect(links.map(({ assetId }) => assetId).toSorted()).toEqual([assetId, local.id].toSorted());
    });

    it('links a run over two albums, and raises a notification only for the album that gained a link', async () => {
      const { ctx, sut, link, newAlbum, getLinks } = setup();
      const a = await newAlbum();
      const b = await newAlbum();
      const { user } = await ctx.newUser();
      const { asset: held } = await ctx.newAsset({ ownerId: user.id });
      const { asset: added } = await ctx.newAsset({ ownerId: user.id });
      await link({ albumId: a.remoteId, assetId: held.id, assetInstance: THIS });

      const lines: LinkLine[] = [
        { albumId: a.remoteId, assetId: held.id, assetInstance: THIS },
        { albumId: b.remoteId, assetId: added.id, assetInstance: THIS },
        { albumId: b.remoteId, assetId: added.id, assetInstance: THIS },
        { albumId: randomUUID(), assetId: added.id, assetInstance: THIS },
        { albumId: b.remoteId, assetId: randomUUID(), assetInstance: THIS },
      ];
      const effects = await db.transaction().execute((trx) => sut.link.apply(trx, PEER, lines));

      expect(effects).toEqual([
        { type: 'albumChanged', albumId: a.albumId, listChanged: false, userIds: [] },
        { type: 'albumChanged', albumId: b.albumId, listChanged: false, userIds: [] },
        { type: 'assets', albumId: b.albumId },
      ]);
      expect(await getLinks(a.albumId)).toEqual([{ assetId: held.id }]);
      expect(await getLinks(b.albumId)).toEqual([{ assetId: added.id }]);
    });

    it('costs the same number of queries for 1000 lines as for 10', async () => {
      const { ctx, sut, newAlbum, getLinks } = setup();
      const { user } = await ctx.newUser();

      const applyLinks = async (count: number) => {
        const { albumId, remoteId } = await newAlbum();
        const lines: LinkLine[] = [];
        for (let i = 0; i < count; i++) {
          const { asset } = await ctx.newAsset({ ownerId: user.id });
          lines.push({ albumId: remoteId, assetId: asset.id, assetInstance: THIS });
        }
        const counter = newQueryCounter();
        await db
          .withPlugin(counter.plugin)
          .transaction()
          .execute((trx) => sut.link.apply(trx, PEER, lines));
        expect(await getLinks(albumId)).toHaveLength(count);
        return counter.count();
      };

      const small = await applyLinks(10);
      const large = await applyLinks(1000);

      expect(large).toBe(small);
    }, 120_000);

    it.each([
      ['a remote asset not known', OTHER],
      ['a local asset not known', THIS],
    ])('skips %s', async (_, instance) => {
      const { link, newAlbum, getLinks } = setup();
      const { albumId, remoteId } = await newAlbum();

      const effects = await link({ albumId: remoteId, assetId: randomUUID(), assetInstance: instance });

      expect(effects).toEqual([]);
      expect(await getLinks(albumId)).toEqual([]);
    });

    it('skips a remote asset named as a local one', async () => {
      const { link, newAlbum, newAsset, getLinks } = setup();
      const { albumId, remoteId } = await newAlbum();
      const { assetId } = await newAsset(OTHER);

      await link({ albumId: remoteId, assetId, assetInstance: THIS });

      expect(await getLinks(albumId)).toEqual([]);
    });

    it('skips an album not known, and an album of another home', async () => {
      const { link, newAlbum, newAsset, getLinks } = setup();
      const { line } = await newAsset(OTHER);
      const { albumId, remoteId } = await newAlbum(THIRD);

      const unknown = await link({ albumId: randomUUID(), assetId: line.id, assetInstance: OTHER });
      const otherHome = await link({ albumId: remoteId, assetId: line.id, assetInstance: OTHER }, PEER);

      expect([unknown, otherHome]).toEqual([[], []]);
      expect(await getLinks(albumId)).toEqual([]);
    });
  });

  describe('linkDelete', () => {
    it('unlinks a remote asset and a local asset, and keeps both', async () => {
      const { ctx, link, linkDelete, find, newAlbum, newAsset, getLinks } = setup();
      const { albumId, remoteId } = await newAlbum();
      const { line, assetId } = await newAsset(OTHER);
      const { user } = await ctx.newUser();
      const { asset: local } = await ctx.newAsset({ ownerId: user.id });
      await link({ albumId: remoteId, assetId: line.id, assetInstance: OTHER });
      await link({ albumId: remoteId, assetId: local.id, assetInstance: THIS });

      await linkDelete({ albumId: remoteId, assetId: line.id, assetInstance: OTHER });
      await linkDelete({ albumId: remoteId, assetId: local.id, assetInstance: THIS });

      expect(await getLinks(albumId)).toEqual([]);
      await expect(find(line)).resolves.toBe(assetId);
      expect(await db.selectFrom('asset').select('id').where('id', '=', local.id).execute()).toHaveLength(1);
    });

    it('unlinks a run over two albums', async () => {
      const { ctx, sut, link, newAlbum, getLinks } = setup();
      const a = await newAlbum();
      const b = await newAlbum();
      const { user } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });
      for (const album of [a, b]) {
        await link({ albumId: album.remoteId, assetId: first.id, assetInstance: THIS });
        await link({ albumId: album.remoteId, assetId: second.id, assetInstance: THIS });
      }

      const effects = await db.transaction().execute((trx) =>
        sut.linkDelete.apply(trx, PEER, [
          { albumId: a.remoteId, assetId: first.id, assetInstance: THIS },
          { albumId: a.remoteId, assetId: second.id, assetInstance: THIS },
          { albumId: b.remoteId, assetId: first.id, assetInstance: THIS },
          { albumId: b.remoteId, assetId: second.id, assetInstance: THIS },
        ]),
      );

      expect(effects).toEqual([
        { type: 'albumChanged', albumId: a.albumId, listChanged: false, userIds: [] },
        { type: 'albumChanged', albumId: b.albumId, listChanged: false, userIds: [] },
      ]);
      expect(await getLinks(a.albumId)).toEqual([]);
      expect(await getLinks(b.albumId)).toEqual([]);
    });

    it('asks for the album to be refreshed when the asset was not linked', async () => {
      const { ctx, linkDelete, newAlbum } = setup();
      const { albumId, remoteId } = await newAlbum();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const effects = await linkDelete({ albumId: remoteId, assetId: asset.id, assetInstance: THIS });

      expect(effects).toEqual([{ type: 'albumChanged', albumId, listChanged: false, userIds: [] }]);
    });

    it('skips an album of another home, and an asset not known', async () => {
      const { link, linkDelete, newAlbum, newAsset, getLinks } = setup();
      const { line, assetId } = await newAsset(OTHER);
      const { albumId, remoteId } = await newAlbum(THIRD);
      await link({ albumId: remoteId, assetId: line.id, assetInstance: OTHER }, THIRD);

      const otherHome = await linkDelete({ albumId: remoteId, assetId: line.id, assetInstance: OTHER }, PEER);
      const unknown = await linkDelete({ albumId: remoteId, assetId: randomUUID(), assetInstance: OTHER }, THIRD);

      expect([otherHome, unknown]).toEqual([[], []]);
      expect(await getLinks(albumId)).toEqual([{ assetId }]);
    });
  });
});
