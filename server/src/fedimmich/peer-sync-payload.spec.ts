import { describe, expect, it } from 'vitest';
import { AssetFileType, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import {
  AssetRow,
  InvalidAckError,
  SyncRequestSchema,
  UserRow,
  ackTime,
  mapAsset,
  mapUser,
  originalFileName,
  parseAck,
  remoteFileName,
  toAck,
} from 'src/fedimmich/peer-sync-payload.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER = '11111111-2222-7333-8444-555555555555';
const HERE = 'a.example';

const asset = (overrides: Partial<AssetRow> = {}): AssetRow => ({
  id: ID,
  ownerId: OTHER,
  ownerInstance: null,
  ownerRemoteId: null,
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
    [AssetFileType.FullSize, false, 'fullsize.jpg'],
    [AssetFileType.FullSize, true, 'fullsize-edited.jpg'],
    [AssetFileType.Preview, false, 'preview.jpg'],
    [AssetFileType.Preview, true, 'preview-edited.jpg'],
    [AssetFileType.Thumbnail, false, 'thumbnail.jpg'],
    [AssetFileType.Thumbnail, true, 'thumbnail-edited.jpg'],
    [AssetFileType.Sidecar, false, 'sidecar.jpg'],
    [AssetFileType.Sidecar, true, 'sidecar-edited.jpg'],
    [AssetFileType.EncodedVideo, false, 'encoded-video.jpg'],
    [AssetFileType.EncodedVideo, true, 'encoded-video-edited.jpg'],
  ])('names %s (edited: %s) as %s', (type, isEdited, name) => {
    expect(remoteFileName(type, isEdited, '/data/thumbs/x.JPG')).toBe(name);
  });

  it('names the original', () => {
    expect(originalFileName('/data/upload/x.HEIC')).toBe('original.heic');
  });

  it('names nothing without an extension', () => {
    expect(originalFileName('/data/upload/x')).toBeUndefined();
    expect(remoteFileName(AssetFileType.Preview, false, '/data/thumbs/x')).toBeUndefined();
  });
});

describe(mapAsset.name, () => {
  it('names the owner by their own instance and their ID there', () => {
    expect(mapAsset(asset(), HERE)).toMatchObject({ ownerId: OTHER, ownerInstance: HERE });
    expect(mapAsset(asset({ ownerInstance: 'c.example', ownerRemoteId: ID }), HERE)).toMatchObject({
      ownerId: ID,
      ownerInstance: 'c.example',
    });
  });

  it('maps local paths to remote URIs', () => {
    const line = mapAsset(
      asset({
        files: [
          { type: AssetFileType.Preview, isEdited: true, isProgressive: false, isTransparent: false, path: '/p.webp' },
        ],
      }),
      HERE,
    );
    expect(line?.originalPath).toBe(`fedimmich://${HERE}/${ID}/original.jpg`);
    expect(line?.files).toEqual([expect.objectContaining({ path: `fedimmich://${HERE}/${ID}/preview-edited.webp` })]);
  });

  it('sends remote paths unchanged', () => {
    const path = `fedimmich://b.example/${ID}/original.jpg`;
    const line = mapAsset(
      asset({
        originalPath: path,
        files: [{ type: AssetFileType.Thumbnail, isEdited: false, isProgressive: false, isTransparent: false, path }],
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
          { type: AssetFileType.Sidecar, isEdited: false, isProgressive: false, isTransparent: false, path: '/x' },
          { type: AssetFileType.Preview, isEdited: false, isProgressive: false, isTransparent: false, path: '/x.é' },
          {
            type: AssetFileType.Thumbnail,
            isEdited: false,
            isProgressive: false,
            isTransparent: false,
            path: '/t.jpg',
          },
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
