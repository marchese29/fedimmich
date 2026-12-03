import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import {
  P,
  T,
  albumDelete,
  albumLine,
  applied,
  assetLine,
  linkDelete,
  linkLine,
  memberDelete,
  memberLine,
  newApplySetup,
  skipped,
  stubSettings,
  unchanged,
  userDelete,
} from 'test/medium/specs/fedimmich/peer-apply.setup.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(stubSettings);

const setup = () => {
  const context = newApplySetup(db);

  const getFiles = (assetId: string) =>
    db.selectFrom('asset_file').selectAll().where('assetId', '=', assetId).orderBy('type').execute();
  const getExif = (assetId: string) =>
    db.selectFrom('asset_exif').selectAll().where('assetId', '=', assetId).executeTakeFirst();
  const getEdits = (assetId: string) =>
    db.selectFrom('asset_edit').selectAll().where('assetId', '=', assetId).orderBy('sequence').execute();
  const getLinks = (albumId: string) =>
    db.selectFrom('album_asset').select('assetId').where('albumId', '=', albumId).execute();

  /** A shadow asset of the album's owner, linked to it. */
  const newLinkedAsset = async (albumId: string, ownerId: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await context.apply(assetLine(id, ownerId, P, extra), linkLine(albumId, id));
    return id;
  };

  return { ...context, getFiles, getExif, getEdits, getLinks, newLinkedAsset };
};

const EXIF = {
  description: 'Sea',
  exifImageWidth: 10,
  exifImageHeight: 20,
  fileSizeInByte: 5_000_000_000,
  orientation: '1',
  dateTimeOriginal: '2026-01-01T00:00:00.000Z',
  modifyDate: null,
  timeZone: 'UTC',
  latitude: 51.5,
  longitude: -0.1,
  projectionType: null,
  city: 'London',
  state: null,
  country: 'UK',
  make: 'Make',
  model: 'Model',
  lensModel: null,
  fNumber: 2.8,
  focalLength: 35,
  iso: 100,
  exposureTime: '1/100',
  profileDescription: null,
  rating: 5,
  fps: null,
};

describe('asset lines', () => {
  it('skips an asset whose owner is not here', async () => {
    const { apply, getAsset } = setup();
    const id = randomUUID();

    expect(await apply(assetLine(id, randomUUID()))).toEqual([skipped('asset', id, 'owner_missing')]);
    expect(await getAsset(id)).toBeUndefined();
  });

  it("leaves a local user's asset alone", async () => {
    const { apply, ctx, getAsset } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const before = await getAsset(asset.id);
    const absent = randomUUID();

    expect(await apply(assetLine(asset.id, user.id), assetLine(absent, user.id))).toEqual([
      unchanged('asset', asset.id),
      unchanged('asset', absent),
    ]);
    expect(await getAsset(asset.id)).toEqual(before);
    expect(await getAsset(absent)).toBeUndefined();
  });

  it('skips an asset with a local path at parse', async () => {
    const { apply, getAsset, newShadow } = setup();
    const owner = await newShadow(P);
    const id = randomUUID();

    expect(await apply(assetLine(id, owner.id, P, { originalPath: '/data/upload/x.jpg' }))).toEqual([
      skipped('asset', id, 'invalid_line'),
    ]);
    expect(await getAsset(id)).toBeUndefined();
  });

  it("skips an asset whose files are not at its owner's instance", async () => {
    const { apply, getAsset, newShadow } = setup();
    const owner = await newShadow(P);
    const relayed = await newShadow(T);
    const [atT, atP] = [randomUUID(), randomUUID()];
    const preview = (id: string) => ({
      type: AssetFileType.Preview,
      isEdited: false,
      isProgressive: false,
      isTransparent: false,
      path: `fedimmich://${T}/${id}/preview.jpg`,
    });

    expect(
      await apply(assetLine(atT, owner.id, P, { files: [preview(atT)] }), assetLine(atP, relayed.id, P, { files: [] })),
    ).toEqual([skipped('asset', atT, 'wrong_origin'), skipped('asset', atP, 'wrong_origin')]);
    expect(await getAsset(atT)).toBeUndefined();
    expect(await getAsset(atP)).toBeUndefined();
  });

  it("skips another owner's asset ID, local or shadow", async () => {
    const { apply, ctx, getAsset, newShadow } = setup();
    const owner = await newShadow(P);
    const other = await newShadow(P);
    const { user } = await ctx.newUser();
    const { asset: local } = await ctx.newAsset({ ownerId: user.id });
    const shadow = randomUUID();
    await apply(assetLine(shadow, other.id));
    const before = [await getAsset(local.id), await getAsset(shadow)];

    expect(await apply(assetLine(local.id, owner.id), assetLine(shadow, owner.id))).toEqual([
      skipped('asset', local.id, 'asset_id_taken'),
      skipped('asset', shadow, 'asset_id_taken'),
    ]);
    expect([await getAsset(local.id), await getAsset(shadow)]).toEqual(before);
  });

  it("skips a second asset with the owner's checksum", async () => {
    const { apply, getAsset, newShadow } = setup();
    const owner = await newShadow(P);
    const [first, second] = [randomUUID(), randomUUID()];
    const line = assetLine(first, owner.id);

    expect(await apply(line, assetLine(second, owner.id, P, { checksum: line.data.checksum }))).toEqual([
      applied('asset', first),
      skipped('asset', second, 'duplicate_checksum'),
    ]);
    expect(await getAsset(second)).toBeUndefined();
  });

  it('creates an asset with its files, EXIF and edits', async () => {
    const { apply, getAsset, getEdits, getExif, getFiles, newShadow } = setup();
    const owner = await newShadow(P);
    const id = randomUUID();
    const edit = { id: randomUUID(), sequence: 0, action: AssetEditAction.Rotate, parameters: { angle: 90 } };
    const line = assetLine(id, owner.id, P, { exif: EXIF, edits: [edit], isEdited: true });

    expect(await apply(line)).toEqual([applied('asset', id)]);

    expect(await getAsset(id)).toMatchObject({
      ownerId: owner.id,
      type: AssetType.Image,
      originalPath: line.data.originalPath,
      checksum: Buffer.from(line.data.checksum, 'base64'),
      libraryId: null,
      isExternal: false,
      isOffline: false,
      isFavorite: false,
      isEdited: true,
      status: AssetStatus.Active,
      visibility: AssetVisibility.Timeline,
    });
    expect(await getFiles(id)).toEqual([
      expect.objectContaining({ type: AssetFileType.Preview, path: `fedimmich://${P}/${id}/preview.jpg` }),
    ]);
    expect(await getExif(id)).toMatchObject({ city: 'London', fileSizeInByte: 5_000_000_000 });
    expect(await getEdits(id)).toEqual([expect.objectContaining(edit)]);
  });

  it('marks a deleted asset as trashed', async () => {
    const { apply, getAsset, newShadow } = setup();
    const owner = await newShadow(P);
    const id = randomUUID();

    await apply(assetLine(id, owner.id, P, { deletedAt: '2026-02-01T00:00:00.000Z' }));

    expect(await getAsset(id)).toMatchObject({ status: AssetStatus.Trashed, deletedAt: expect.any(Date) });
  });

  it('updates every part, and changes nothing when nothing changed', async () => {
    const { apply, getAsset, getEdits, getExif, getFiles, newShadow } = setup();
    const owner = await newShadow(P);
    const id = randomUUID();
    const edit = { id: randomUUID(), sequence: 0, action: AssetEditAction.Rotate, parameters: { angle: 90 } };
    const first = assetLine(id, owner.id, P, { exif: EXIF, edits: [edit], isEdited: true });
    await apply(first);
    const thumbnail = {
      type: AssetFileType.Thumbnail,
      isEdited: false,
      isProgressive: true,
      isTransparent: false,
      path: `fedimmich://${P}/${id}/thumbnail.webp`,
    };
    const update = {
      ...first.data,
      width: 30,
      files: [thumbnail],
      exif: null,
      edits: [{ ...edit, parameters: { angle: 180 } }],
    };

    expect(await apply({ ...first, data: update })).toEqual([applied('asset', id)]);
    expect(await getAsset(id)).toMatchObject({ width: 30 });
    expect(await getFiles(id)).toEqual([
      expect.objectContaining({ type: AssetFileType.Thumbnail, isProgressive: true }),
    ]);
    expect(await getExif(id)).toBeUndefined();
    expect(await getEdits(id)).toEqual([expect.objectContaining({ parameters: { angle: 180 } })]);

    const state = async () => [await getAsset(id), await getFiles(id), await getExif(id), await getEdits(id)];
    const before = await state();
    expect(await apply({ ...first, data: update })).toEqual([unchanged('asset', id)]);
    expect(await state()).toEqual(before);
  });

  it('leaves EXIF and edits unchanged when they are equal', async () => {
    const { apply, getEdits, getExif, newShadow } = setup();
    const owner = await newShadow(P);
    const id = randomUUID();
    const edit = { id: randomUUID(), sequence: 0, action: AssetEditAction.Crop, parameters: { x: 1, y: 2 } };
    const line = assetLine(id, owner.id, P, { exif: EXIF, edits: [edit], isEdited: true });
    await apply(line);
    const before = [await getExif(id), await getEdits(id)];

    // The same parameters in another key order are the same JSON object.
    const reordered = { ...line.data, edits: [{ ...edit, parameters: { y: 2, x: 1 } }] };
    expect(await apply({ ...line, data: reordered })).toEqual([unchanged('asset', id)]);
    expect([await getExif(id), await getEdits(id)]).toEqual(before);
  });

  it("never takes an edit ID from a local user's asset", async () => {
    const { apply, ctx, getEdits, newShadow } = setup();
    const { user } = await ctx.newUser();
    const { asset: local } = await ctx.newAsset({ ownerId: user.id });
    const editId = randomUUID();
    await db
      .insertInto('asset_edit')
      .values({
        id: editId,
        assetId: local.id,
        sequence: 0,
        action: AssetEditAction.Mirror,
        parameters: { axis: 'horizontal' } as never,
      })
      .execute();
    const owner = await newShadow(P);
    const id = randomUUID();
    const edit = { id: editId, sequence: 0, action: AssetEditAction.Rotate, parameters: { angle: 90 } };

    expect(await apply(assetLine(id, owner.id, P, { edits: [edit] }))).toEqual([applied('asset', id)]);
    expect(await getEdits(local.id)).toEqual([expect.objectContaining({ id: editId, action: AssetEditAction.Mirror })]);
    expect(await getEdits(id)).toEqual([]);
  });

  describe('a live photo', () => {
    it("keeps a video half of the same owner, and drops a local user's or a missing one", async () => {
      const { apply, ctx, getAsset, newShadow } = setup();
      const owner = await newShadow(P);
      const { user } = await ctx.newUser();
      const { asset: localVideo } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      const [video, still, stealing, dangling] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const videoLine = assetLine(video, owner.id, P, { type: AssetType.Video, visibility: AssetVisibility.Hidden });

      await apply(
        videoLine,
        assetLine(still, owner.id, P, { livePhotoVideoId: video }),
        assetLine(stealing, owner.id, P, { livePhotoVideoId: localVideo.id }),
        assetLine(dangling, owner.id, P, { livePhotoVideoId: randomUUID() }),
      );

      expect(await getAsset(still)).toMatchObject({ livePhotoVideoId: video });
      expect(await getAsset(stealing)).toMatchObject({ livePhotoVideoId: null });
      expect(await getAsset(dangling)).toMatchObject({ livePhotoVideoId: null });
    });
  });

  describe('an asset relayed from a third instance', () => {
    it('is created, and updated while the peer vouches for it', async () => {
      const { apply, getAsset, newRemoteAlbum, newShadow } = setup();
      const { albumId } = await newRemoteAlbum();
      const relayed = await newShadow(T);
      const id = randomUUID();
      const line = assetLine(id, relayed.id, T);

      expect(await apply(line, linkLine(albumId, id))).toEqual([applied('asset', id), applied('link', albumId)]);
      expect(await apply({ ...line, data: { ...line.data, width: 99 } })).toEqual([applied('asset', id)]);
      expect(await getAsset(id)).toMatchObject({ width: 99 });
    });

    it('is updated while it is in no album', async () => {
      const { apply, getAsset, newShadow } = setup();
      const relayed = await newShadow(T);
      const id = randomUUID();
      const line = assetLine(id, relayed.id, T);
      await apply(line);

      expect(await apply({ ...line, data: { ...line.data, width: 99 } })).toEqual([applied('asset', id)]);
      expect(await getAsset(id)).toMatchObject({ width: 99 });
    });

    it('is not updated while it is only in an album homed at the third instance', async () => {
      const { apply, ctx, getAsset, newShadow, sut } = setup();
      const relayed = await newShadow(T);
      const { user } = await ctx.newUser();
      const albumId = randomUUID();
      const id = randomUUID();
      const line = assetLine(id, relayed.id, T);
      await sut.applyBatch(T, [
        albumLine(albumId),
        memberLine(albumId, relayed.id, AlbumUserRole.Owner),
        memberLine(albumId, user.id),
        line,
        linkLine(albumId, id),
      ]);
      const before = await getAsset(id);

      expect(await apply({ ...line, data: { ...line.data, width: 99 } })).toEqual([
        skipped('asset', id, 'not_vouched'),
      ]);
      expect(await getAsset(id)).toEqual(before);
    });

    it('is vouched for as a video half through its still', async () => {
      const { apply, getAsset, newRemoteAlbum, newShadow, sut } = setup();
      const { albumId } = await newRemoteAlbum();
      const relayed = await newShadow(T);
      const [video, still] = [randomUUID(), randomUUID()];
      const videoLine = assetLine(video, relayed.id, T, { type: AssetType.Video, visibility: AssetVisibility.Hidden });
      await sut.applyBatch(T, [videoLine]);
      await apply(assetLine(still, relayed.id, T, { livePhotoVideoId: video }), linkLine(albumId, still));

      expect(await apply({ ...videoLine, data: { ...videoLine.data, width: 99 } })).toEqual([applied('asset', video)]);
      expect(await getAsset(video)).toMatchObject({ width: 99 });
    });
  });
});

describe('link lines', () => {
  it("links an asset to an album homed at the peer, a local user's included", async () => {
    const { apply, getLinks, newRemoteAlbum, newShadow, ctx } = setup();
    const { albumId, member } = await newRemoteAlbum();
    const owner = await newShadow(P);
    const id = randomUUID();
    const { asset: local } = await ctx.newAsset({ ownerId: member.id });
    await apply(assetLine(id, owner.id));

    expect(await apply(linkLine(albumId, id), linkLine(albumId, local.id), linkLine(albumId, id))).toEqual([
      applied('link', albumId),
      applied('link', albumId),
      unchanged('link', albumId),
    ]);
    expect(await getLinks(albumId)).toHaveLength(2);
  });

  it('skips an album not homed at the peer, and an asset that is not here', async () => {
    const { apply, ctx, getLinks, newRemoteAlbum } = setup();
    const { albumId } = await newRemoteAlbum();
    const { user } = await ctx.newUser();
    const { album: local } = await ctx.newAlbum({ ownerId: user.id });
    const { asset } = await ctx.newAsset({ ownerId: user.id });

    expect(await apply(linkLine(local.id, asset.id), linkLine(albumId, randomUUID()))).toEqual([
      skipped('link', local.id, 'album_not_homed_here'),
      skipped('link', albumId, 'asset_missing'),
    ]);
    expect(await getLinks(local.id)).toEqual([]);
    expect(await getLinks(albumId)).toEqual([]);
  });
});

describe('linkDelete lines', () => {
  it('deletes a shadow asset and its video half when their last link goes', async () => {
    const { apply, getAsset, newLinkedAsset, newRemoteAlbum } = setup();
    const { albumId, owner } = await newRemoteAlbum();
    const video = randomUUID();
    await apply(assetLine(video, owner.id, P, { type: AssetType.Video, visibility: AssetVisibility.Hidden }));
    const still = await newLinkedAsset(albumId, owner.id, { livePhotoVideoId: video });

    expect(await apply(linkDelete(albumId, still))).toEqual([applied('linkDelete', albumId)]);
    expect(await getAsset(still)).toBeUndefined();
    expect(await getAsset(video)).toBeUndefined();
  });

  it("keeps a local user's asset, and a shadow asset still in another album", async () => {
    const { apply, ctx, getAsset, newLinkedAsset, newRemoteAlbum } = setup();
    const { albumId, owner, member } = await newRemoteAlbum();
    const { asset: local } = await ctx.newAsset({ ownerId: member.id });
    await apply(linkLine(albumId, local.id));
    const shared = await newLinkedAsset(albumId, owner.id);
    const { album: other } = await ctx.newAlbum({ ownerId: member.id });
    await ctx.newAlbumAsset({ albumId: other.id, assetId: shared });

    await apply(linkDelete(albumId, local.id), linkDelete(albumId, shared));

    expect(await getAsset(local.id)).toBeDefined();
    expect(await getAsset(shared)).toBeDefined();
  });

  it('is unchanged when the link is not there, and skips an album not homed at the peer', async () => {
    const { apply, ctx, getLinks, newRemoteAlbum } = setup();
    const { albumId } = await newRemoteAlbum();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { album: local } = await ctx.newAlbum({ ownerId: user.id }, [asset.id]);

    expect(await apply(linkDelete(albumId, randomUUID()), linkDelete(local.id, asset.id))).toEqual([
      unchanged('linkDelete', albumId),
      skipped('linkDelete', local.id, 'album_not_homed_here'),
    ]);
    expect(await getLinks(local.id)).toHaveLength(1);
  });
});

describe('removing an album', () => {
  it('deletes its orphans when the owner goes, and keeps assets that are elsewhere', async () => {
    const { apply, ctx, getAlbum, getAsset, newLinkedAsset, newRemoteAlbum } = setup();
    const { albumId, owner, member } = await newRemoteAlbum();
    const video = randomUUID();
    await apply(assetLine(video, owner.id, P, { type: AssetType.Video, visibility: AssetVisibility.Hidden }));
    const orphan = await newLinkedAsset(albumId, owner.id, { livePhotoVideoId: video });
    const shared = await newLinkedAsset(albumId, owner.id);
    const { album: other } = await ctx.newAlbum({ ownerId: member.id });
    await ctx.newAlbumAsset({ albumId: other.id, assetId: shared });
    const { asset: local } = await ctx.newAsset({ ownerId: member.id });
    await apply(linkLine(albumId, local.id));

    expect(await apply(memberDelete(albumId, owner.id))).toEqual([applied('memberDelete', owner.id)]);

    expect(await getAlbum(albumId)).toBeUndefined();
    expect(await getAsset(orphan)).toBeUndefined();
    expect(await getAsset(video)).toBeUndefined();
    expect(await getAsset(shared)).toBeDefined();
    expect(await getAsset(local.id)).toBeDefined();
  });

  it('deletes its orphans when the last local member goes', async () => {
    const { apply, getAlbum, getAsset, newLinkedAsset, newRemoteAlbum } = setup();
    const { albumId, owner, member } = await newRemoteAlbum();
    const orphan = await newLinkedAsset(albumId, owner.id);

    await apply(memberDelete(albumId, member.id));

    expect(await getAlbum(albumId)).toBeUndefined();
    expect(await getAsset(orphan)).toBeUndefined();
  });

  it("deletes another user's shadow asset that was only in the album when its owner is deleted", async () => {
    const { apply, getAlbum, getAsset, newRemoteAlbum, newShadow } = setup();
    const { albumId, owner } = await newRemoteAlbum();
    const contributor = await newShadow(P);
    await apply(memberLine(albumId, contributor.id));
    const id = randomUUID();
    await apply(assetLine(id, contributor.id), linkLine(albumId, id));

    expect(await apply(userDelete(owner.id))).toEqual([applied('userDelete', owner.id)]);

    expect(await getAlbum(albumId)).toBeUndefined();
    expect(await getAsset(id)).toBeUndefined();
  });

  it('keeps a video half that a remaining still names', async () => {
    const { apply, ctx, getAsset, newLinkedAsset, newRemoteAlbum } = setup();
    const { albumId, owner, member } = await newRemoteAlbum();
    const video = randomUUID();
    await apply(assetLine(video, owner.id, P, { type: AssetType.Video, visibility: AssetVisibility.Hidden }));
    const orphan = await newLinkedAsset(albumId, owner.id, { livePhotoVideoId: video });
    const kept = await newLinkedAsset(albumId, owner.id, { livePhotoVideoId: video });
    const { album: other } = await ctx.newAlbum({ ownerId: member.id });
    await ctx.newAlbumAsset({ albumId: other.id, assetId: kept });

    await apply(albumDelete(albumId));

    expect(await getAsset(orphan)).toBeUndefined();
    expect(await getAsset(kept)).toBeDefined();
    expect(await getAsset(video)).toBeDefined();
  });
});
