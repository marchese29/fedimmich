import { describe, expect, it } from 'vitest';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { InvalidLineError, parseLine } from 'src/fedimmich/peer-sync-line.js';
import {
  AssetRow,
  InvalidAckError,
  PeerSyncLine,
  mapAlbum,
  mapAsset,
  mapUser,
  toAck,
} from 'src/fedimmich/peer-sync-payload.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER = '11111111-2222-7333-8444-555555555555';
const EDIT = '22222222-3333-7444-8555-666666666666';
const HERE = 'a.example';

const row: AssetRow = {
  id: ID,
  ownerId: OTHER,
  type: AssetType.Image,
  originalPath: '/data/upload/photo.JPG',
  originalFileName: 'photo.JPG',
  checksum: 'Y2hlY2tzdW0=',
  checksumAlgorithm: ChecksumAlgorithm.sha1File,
  thumbhash: 'dGh1bWI=',
  fileCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
  fileModifiedAt: '2026-01-02T00:00:00+00:00',
  localDateTime: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-03T00:00:00.000Z'),
  duration: null,
  width: 10,
  height: 20,
  visibility: AssetVisibility.Timeline,
  deletedAt: null,
  livePhotoVideoId: OTHER,
  isEdited: true,
  files: [
    { type: AssetFileType.Preview, isEdited: false, isProgressive: false, isTransparent: false, path: '/t/p.jpg' },
    { type: AssetFileType.Preview, isEdited: true, isProgressive: true, isTransparent: false, path: '/t/pe.jpg' },
  ],
  exif: {
    description: 'Sea',
    exifImageWidth: 10,
    exifImageHeight: 20,
    fileSizeInByte: 5_000_000_000,
    orientation: '1',
    dateTimeOriginal: new Date('2026-01-01T00:00:00.000Z'),
    modifyDate: null,
    timeZone: 'UTC+1',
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
  },
  edits: [{ id: EDIT, sequence: 0, action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
};

const userLine = () =>
  mapUser(
    {
      id: ID,
      name: 'Ada',
      profileImagePath: '/p/a.png',
      profileChangedAt: '2026-02-01T00:00:00.000Z',
      deletedAt: null,
      instance: null,
    },
    HERE,
  );

const assetLine = () => mapAsset(row, HERE)!;

const asset = (data: unknown) => ({ type: 'asset', data, ack: toAck('assetCreate', ID) });

describe(parseLine.name, () => {
  it.each<[string, PeerSyncLine]>([
    ['a user', { type: 'user', data: userLine(), ack: toAck('user', ID) }],
    ['a co-member user', { type: 'user', data: { id: ID, instance: 'c.example:8443', name: 'Cy', deletedAt: null } }],
    ['a user delete', { type: 'userDelete', data: { userId: ID }, ack: toAck('userDelete', ID) }],
    ['an asset', asset(assetLine()) as PeerSyncLine],
    [
      'an asset without parts',
      asset({ ...assetLine(), files: [], exif: null, edits: [], thumbhash: null }) as PeerSyncLine,
    ],
    [
      'an album',
      {
        type: 'album',
        data: mapAlbum({
          id: ID,
          albumName: 'Trip',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
        ack: toAck('album', ID),
      },
    ],
    ['an album delete', { type: 'albumDelete', data: { albumId: ID }, ack: toAck('albumDelete', ID) }],
    ['a member', { type: 'member', data: { albumId: ID, userId: OTHER, role: 'viewer' }, ack: toAck('member', ID) }],
    ['a member delete', { type: 'memberDelete', data: { albumId: ID, userId: OTHER }, ack: toAck('memberDelete', ID) }],
    ['a link', { type: 'link', data: { albumId: ID, assetId: OTHER }, ack: toAck('link', ID) }],
    ['a link delete', { type: 'linkDelete', data: { albumId: ID, assetId: OTHER }, ack: toAck('linkDelete', ID) }],
    ['an ack', { type: 'ack', data: {}, ack: toAck('assetUpdate', ID) }],
    ['a reset', { type: 'reset', data: {} }],
    ['a complete', { type: 'complete', data: {}, ack: toAck('complete', ID) }],
  ])('parses %s', (_, line) => {
    const parsed = parseLine(JSON.parse(JSON.stringify(line)));
    expect(parsed.line?.type).toBe(line.type);
    expect(parsed.ack).toBe(line.ack);
  });

  it('decodes bytes and dates', () => {
    const { line } = parseLine(JSON.parse(JSON.stringify(asset(assetLine()))));
    expect(line?.type === 'asset' && line.data.checksum).toEqual(Buffer.from('checksum'));
    const user = parseLine({ type: 'user', data: userLine() });
    expect(user.line?.type === 'user' && user.line.data.avatar).toEqual({
      changedAt: new Date('2026-02-01T00:00:00.000Z'),
      extension: 'png',
    });
  });

  it.each<[string, unknown]>([
    ['a local original path', { ...assetLine(), originalPath: '/data/upload/photo.jpg' }],
    ['a local file path', { ...assetLine(), files: [{ ...assetLine().files[0], path: '/data/thumbs/p.jpg' }] }],
    ['a path for another asset', { ...assetLine(), originalPath: `fedimmich://${HERE}/${OTHER}/original.jpg` }],
    ['an avatar path', { ...assetLine(), originalPath: `fedimmich://${HERE}/user/${ID}/1.png` }],
    ['a bad enum', { ...assetLine(), type: 'PHOTO' }],
    ['a bad visibility', { ...assetLine(), visibility: AssetVisibility.Archive }],
    ['a bad UUID', { ...assetLine(), ownerId: 'not-a-uuid' }],
    ['an upper-case UUID', { ...assetLine(), livePhotoVideoId: EDIT.replace('2', 'A') }],
    ['a width over 32 bits', { ...assetLine(), width: 2 ** 31 }],
    ['a fractional duration', { ...assetLine(), duration: 1.5 }],
    ['a NUL in a name', { ...assetLine(), originalFileName: 'a\0b' }],
    ['a NUL in edit parameters', { ...assetLine(), edits: [{ ...assetLine().edits[0], parameters: { a: 'x\0' } }] }],
    [
      'edit parameters that are not an object',
      { ...assetLine(), edits: [{ ...assetLine().edits[0], parameters: [1] }] },
    ],
    ['a repeated file', { ...assetLine(), files: [assetLine().files[0], assetLine().files[0]] }],
    [
      'a repeated edit sequence',
      { ...assetLine(), edits: [assetLine().edits[0], { ...assetLine().edits[0], id: OTHER }] },
    ],
    ['a bad date', { ...assetLine(), createdAt: 'yesterday' }],
    ['bad base64', { ...assetLine(), checksum: 'not base64!' }],
    ['an EXIF integer that is not whole', { ...assetLine(), exif: { ...assetLine().exif, iso: 100.5 } }],
  ])('skips an asset with %s', (_, data) => {
    const parsed = parseLine(asset(data));
    expect(parsed.line).toBeUndefined();
    expect(parsed.ack).toBe(toAck('assetCreate', ID));
    expect(parsed.id).toBe(ID);
  });

  it.each<[string, unknown]>([
    ['an unknown type', { type: 'bogus', data: {} }],
    [
      'a user with a bad instance',
      { type: 'user', data: { id: ID, instance: 'Bad_Host', name: 'x', deletedAt: null } },
    ],
    [
      'a user with an avatar from before 1970',
      { type: 'user', data: { ...userLine(), avatar: { changedAt: '1969-12-31T23:59:59.000Z', extension: 'png' } } },
    ],
    [
      'a user with a bad avatar extension',
      { type: 'user', data: { ...userLine(), avatar: { changedAt: '2026-01-01T00:00:00.000Z', extension: '../x' } } },
    ],
    ['a member with a bad role', { type: 'member', data: { albumId: ID, userId: OTHER, role: 'admin' } }],
    ['data that is not an object', { type: 'link', data: 'x' }],
  ])('skips %s', (_, line) => {
    expect(parseLine(line).line).toBeUndefined();
  });

  it('throws on a bad ack', () => {
    expect(() => parseLine({ type: 'complete', data: {}, ack: 'complete|nope|' })).toThrow(InvalidAckError);
  });

  it.each([null, 'line', [], { data: {} }, { type: 'ack', data: {}, ack: 1 }])('throws on envelope %j', (value) => {
    expect(() => parseLine(value)).toThrow(InvalidLineError);
  });
});
