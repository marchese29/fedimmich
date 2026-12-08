import { describe, expect, it } from 'vitest';
import { AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import {
  AlbumRow,
  AssetRow,
  InvalidAckError,
  SyncRequestSchema,
  UserRow,
  ackTime,
  mapAlbum,
  mapAsset,
  mapUser,
  originalFileName,
  parseAck,
  parseRemoteFileName,
  remoteFileName,
  toAck,
} from 'src/fedimmich/peer-sync-payload.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER = '11111111-2222-7333-8444-555555555555';
const HERE = 'a.example';
const VIDEO = '22222222-2222-7333-8444-555555555555';
const REMOTE = '33333333-2222-7333-8444-555555555555';
const REMOTE_OWNER = '44444444-2222-7333-8444-555555555555';
const REMOTE_VIDEO = '55555555-2222-7333-8444-555555555555';
const UPDATED = '2026-12-06T21:15:00.123456+00:00';
const VERSION = 1_796_591_700_123;

const asset = (overrides: Partial<AssetRow> = {}): AssetRow => ({
  id: ID,
  ownerId: OTHER,
  type: AssetType.Image,
  originalPath: '/data/upload/photo.JPG',
  originalFileName: 'photo.JPG',
  checksum: 'Y2hlY2tzdW0=',
  checksumAlgorithm: ChecksumAlgorithm.sha1File,
  thumbhash: null,
  fileCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
  fileModifiedAt: '2026-01-02T00:00:00+00:00',
  localDateTime: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-03T00:00:00.000Z'),
  duration: null,
  width: 10,
  height: 20,
  visibility: AssetVisibility.Timeline,
  deletedAt: null,
  livePhotoVideoId: null,
  isEdited: false,
  files: [],
  exif: null,
  edits: [],
  remoteId: null,
  ownerRemoteId: null,
  ownerInstance: null,
  livePhotoVideoRemoteId: null,
  ...overrides,
});

const file = (type: AssetFileType, isEdited = false): AssetRow['files'][number] => ({
  type,
  isEdited,
  isProgressive: false,
  isTransparent: false,
  path: '/f.jpg',
  updatedAt: UPDATED,
});

const album = (overrides: Partial<AlbumRow> = {}): AlbumRow => ({
  id: ID,
  ownerId: OTHER,
  albumName: 'Trip',
  description: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  albumThumbnailAssetId: null,
  isActivityEnabled: true,
  order: AssetOrder.Desc,
  thumbnailRemoteId: null,
  thumbnailInstance: null,
  ...overrides,
});

const user = (overrides: Partial<UserRow> = {}): UserRow => ({
  id: ID,
  name: 'Ada',
  profileImagePath: '/data/profile/ada.PNG',
  profileChangedAt: new Date('2026-02-01T00:00:00.000Z'),
  deletedAt: null,
  instance: null,
  remoteId: null,
  ...overrides,
});

describe('acks', () => {
  it('round trips', () => {
    expect(parseAck(toAck('assetCreate', ID))).toEqual({ type: 'assetCreate', updateId: ID, extraId: '' });
    expect(parseAck(toAck('assetBackfill', ID, OTHER))).toEqual({
      type: 'assetBackfill',
      updateId: ID,
      extraId: OTHER,
    });
    expect(parseAck(toAck('linkBackfill', ID, 'complete')).extraId).toBe('complete');
  });

  it.each([
    ['an unknown type', `bogus|${ID}|`],
    ['a missing part', `user|${ID}`],
    ['an extra part', `user|${ID}||`],
    ['an id that is not a UUID', 'user|nope|'],
    ['an extra id that is not a UUID', `user|${ID}|nope`],
  ])('refuses %s', (_, text) => {
    expect(() => parseAck(text)).toThrow(InvalidAckError);
  });

  it('reads cursors', () => {
    expect(SyncRequestSchema.parse({ cursors: [] })).toEqual({ cursors: {} });
    expect(SyncRequestSchema.parse({ cursors: [toAck('user', ID), toAck('linkBackfill', ID, OTHER)] })).toEqual({
      cursors: {
        user: { type: 'user', updateId: ID, extraId: '' },
        linkBackfill: { type: 'linkBackfill', updateId: ID, extraId: OTHER },
      },
    });
  });

  it.each([
    ['a body that is not an object', 'cursors'],
    ['a null body', null],
    ['an array body', [toAck('user', ID)]],
    ['cursors that are not an array', { cursors: toAck('user', ID) }],
    ['a cursor that is not a string', { cursors: [1] }],
    ['a bad cursor', { cursors: ['user|nope|'] }],
    ['a repeated type', { cursors: [toAck('user', ID), toAck('user', OTHER)] }],
  ])('refuses %s', (_, body) => {
    expect(SyncRequestSchema.safeParse(body).success).toBe(false);
  });

  it('reads the time of a v7 UUID', () => {
    expect(ackTime(parseAck(`complete|019b7a2c-8000-7000-8000-000000000000|`))).toEqual(new Date(0x01_9b_7a_2c_80_00));
  });
});

describe('file names', () => {
  it.each([
    [AssetFileType.FullSize, false, `fullsize-${VERSION}.jpg`],
    [AssetFileType.FullSize, true, `fullsize-edited-${VERSION}.jpg`],
    [AssetFileType.Preview, false, `preview-${VERSION}.jpg`],
    [AssetFileType.Preview, true, `preview-edited-${VERSION}.jpg`],
    [AssetFileType.Thumbnail, false, `thumbnail-${VERSION}.jpg`],
    [AssetFileType.Thumbnail, true, `thumbnail-edited-${VERSION}.jpg`],
    [AssetFileType.Sidecar, false, `sidecar-${VERSION}.jpg`],
    [AssetFileType.Sidecar, true, `sidecar-edited-${VERSION}.jpg`],
    [AssetFileType.EncodedVideo, false, `encoded-video-${VERSION}.jpg`],
    [AssetFileType.EncodedVideo, true, `encoded-video-edited-${VERSION}.jpg`],
  ])('names %s (edited: %s) as %s, and reads the name back', (type, isEdited, name) => {
    expect(remoteFileName(type, isEdited, '/data/thumbs/x.JPG', UPDATED)).toBe(name);
    expect(parseRemoteFileName(name)).toEqual({ type, isEdited });
  });

  it.each([
    'original.jpg',
    'preview.jpg',
    'preview-1',
    'preview-edited.jpg',
    'encoded_video-1.mp4',
    'thumbnail-x-1.jpg',
    'Preview-1.jpg',
    'preview-1.jpg/x',
  ])('reads no type from %s', (name) => {
    expect(parseRemoteFileName(name)).toBeUndefined();
  });

  it('names the original', () => {
    expect(originalFileName('/data/upload/x.HEIC')).toBe('original.heic');
  });

  it('names nothing without an extension', () => {
    expect(originalFileName('/data/upload/x')).toBeUndefined();
    expect(remoteFileName(AssetFileType.Preview, false, '/data/thumbs/x', UPDATED)).toBeUndefined();
  });
});

describe(mapAsset.name, () => {
  it('maps local paths to remote URIs', () => {
    const line = mapAsset(
      asset({
        files: [{ ...file(AssetFileType.Preview, true), path: '/p.webp' }],
      }),
      HERE,
    );
    expect(line?.originalPath).toBe(`fedimmich://${HERE}/${ID}/original.jpg`);
    expect(line?.files).toEqual([
      {
        type: AssetFileType.Preview,
        isEdited: true,
        isProgressive: false,
        isTransparent: false,
        path: `fedimmich://${HERE}/${ID}/preview-edited-${VERSION}.webp`,
      },
    ]);
  });

  it('sends remote paths unchanged', () => {
    const path = `fedimmich://b.example/${ID}/original.jpg`;
    const line = mapAsset(
      asset({
        originalPath: path,
        files: [{ ...file(AssetFileType.Thumbnail), path }],
      }),
      HERE,
    );
    expect(line?.originalPath).toBe(path);
    expect(line?.files[0].path).toBe(path);
  });

  it('drops a file that cannot be named', () => {
    const line = mapAsset(
      asset({
        files: [
          { ...file(AssetFileType.Sidecar), path: '/x' },
          { ...file(AssetFileType.Preview), path: '/x.é' },
          { ...file(AssetFileType.Thumbnail), path: '/t.jpg' },
        ],
      }),
      HERE,
    );
    expect(line?.files.map(({ type }) => type)).toEqual([AssetFileType.Thumbnail]);
  });

  it('drops an asset whose original cannot be named', () => {
    expect(mapAsset(asset({ originalPath: '/data/upload/photo' }), HERE)).toBeUndefined();
  });

  it.each([
    [AssetVisibility.Timeline, AssetVisibility.Timeline],
    [AssetVisibility.Archive, AssetVisibility.Timeline],
    [AssetVisibility.Locked, AssetVisibility.Timeline],
    [AssetVisibility.Hidden, AssetVisibility.Hidden],
  ])('sends %s as %s', (visibility, expected) => {
    expect(mapAsset(asset({ visibility }), HERE)?.visibility).toBe(expected);
  });

  it('sends dates as ISO strings', () => {
    const line = mapAsset(asset(), HERE);
    expect(line?.fileCreatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(line?.fileModifiedAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('sends a local asset under its own IDs and this instance', () => {
    expect(mapAsset(asset({ livePhotoVideoId: VIDEO }), HERE)).toMatchObject({
      id: ID,
      ownerId: OTHER,
      ownerInstance: HERE,
      livePhotoVideoId: VIDEO,
    });
  });

  it("sends a remote asset under its IDs on its owner's instance", () => {
    const line = mapAsset(
      asset({
        originalPath: `fedimmich://c.example/${REMOTE}/original.jpg`,
        livePhotoVideoId: VIDEO,
        remoteId: REMOTE,
        ownerRemoteId: REMOTE_OWNER,
        ownerInstance: 'c.example',
        livePhotoVideoRemoteId: REMOTE_VIDEO,
      }),
      HERE,
    );
    expect(line).toMatchObject({
      id: REMOTE,
      ownerId: REMOTE_OWNER,
      ownerInstance: 'c.example',
      livePhotoVideoId: REMOTE_VIDEO,
      originalPath: `fedimmich://c.example/${REMOTE}/original.jpg`,
    });
  });
});

describe(mapAlbum.name, () => {
  it('sends the owner', () => {
    expect(mapAlbum(album(), HERE)).toMatchObject({ id: ID, ownerId: OTHER });
  });

  it('sends no thumbnail', () => {
    expect(mapAlbum(album(), HERE)).toMatchObject({ thumbnailAssetId: null, thumbnailAssetInstance: null });
  });

  it('sends a local thumbnail under this instance', () => {
    expect(mapAlbum(album({ albumThumbnailAssetId: OTHER }), HERE)).toMatchObject({
      thumbnailAssetId: OTHER,
      thumbnailAssetInstance: HERE,
    });
  });

  it("sends a remote thumbnail under its ID on its owner's instance", () => {
    const row = album({ albumThumbnailAssetId: OTHER, thumbnailRemoteId: REMOTE, thumbnailInstance: 'c.example' });
    expect(mapAlbum(row, HERE)).toMatchObject({ thumbnailAssetId: REMOTE, thumbnailAssetInstance: 'c.example' });
  });
});

describe(mapUser.name, () => {
  it('sends a local avatar', () => {
    expect(mapUser(user(), HERE)).toEqual({
      id: ID,
      instance: HERE,
      name: 'Ada',
      deletedAt: null,
      avatar: { changedAt: '2026-02-01T00:00:00.000Z', extension: 'png' },
    });
  });

  it('sends no avatar for an empty path', () => {
    expect(mapUser(user({ profileImagePath: '' }), HERE).avatar).toBeUndefined();
  });

  it('sends a co-member under their remote ID, with no avatar', () => {
    const line = mapUser(
      user({ instance: 'c.example', remoteId: OTHER, profileImagePath: `fedimmich://c.example/user/${OTHER}/1.png` }),
      HERE,
    );
    expect(line).toMatchObject({ id: OTHER, instance: 'c.example' });
    expect(line.avatar).toBeUndefined();
  });
});
