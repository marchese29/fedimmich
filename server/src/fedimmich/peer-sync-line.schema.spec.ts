import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { LINE_DATA_SCHEMAS, LineEnvelopeSchema } from 'src/fedimmich/peer-sync-line.schema.js';
import { AssetRow, ExifLine, mapAlbum, mapAsset, mapUser, toAck } from 'src/fedimmich/peer-sync-payload.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER = '11111111-2222-7333-8444-555555555555';
const HERE = 'a.example';
const CHECKSUM = Buffer.alloc(20, 1).toString('base64');

vi.stubEnv('FEDIMMICH_INSTANCE_NAME', HERE);

const exif: ExifLine = {
  description: '',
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
};

const row: AssetRow = {
  id: ID,
  ownerId: OTHER,
  type: AssetType.Image,
  originalPath: '/data/upload/photo.JPG',
  originalFileName: 'photo.JPG',
  checksum: CHECKSUM,
  checksumAlgorithm: ChecksumAlgorithm.sha1File,
  thumbhash: null,
  fileCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
  fileModifiedAt: new Date('2026-01-02T00:00:00.000Z'),
  localDateTime: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-03T00:00:00.000Z'),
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
      path: '/p/a.jpeg',
      updatedAt: '2026-01-04T00:00:00.000Z',
    },
  ],
  exif,
  edits: [
    { id: OTHER, sequence: 0, action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 5, height: 5 } },
    { id: ID, sequence: 1, action: AssetEditAction.Rotate, parameters: { angle: 90 } },
  ],
  remoteId: null,
  ownerRemoteId: null,
  ownerInstance: null,
  livePhotoVideoRemoteId: null,
};

const asset = mapAsset(row)!;

const user = mapUser({
  id: ID,
  name: 'Ada',
  profileImagePath: '/data/profile/ada.png',
  profileChangedAt: new Date('2026-02-01T00:00:00.000Z'),
  deletedAt: null,
  instance: null,
  remoteId: null,
});

const album = mapAlbum({
  id: ID,
  ownerId: OTHER,
  albumName: 'Trip',
  description: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  albumThumbnailAssetId: OTHER,
  isActivityEnabled: true,
  order: AssetOrder.Desc,
  thumbnailRemoteId: null,
  thumbnailInstance: null,
});

const member = { albumId: ID, userId: OTHER, instance: HERE, role: 'editor', inviterId: null, inviterInstance: null };

const link = { albumId: ID, assetId: OTHER, assetInstance: HERE };

describe('line data schemas', () => {
  it('accepts mapped lines', () => {
    expect(LINE_DATA_SCHEMAS.asset.parse(asset)).toEqual(asset);
    expect(LINE_DATA_SCHEMAS.user.parse(user)).toEqual(user);
    expect(LINE_DATA_SCHEMAS.album.parse(album)).toEqual(album);
    expect(LINE_DATA_SCHEMAS.member.parse(member)).toEqual(member);
    expect(LINE_DATA_SCHEMAS.link.parse(link)).toEqual(link);
    expect(LINE_DATA_SCHEMAS.complete.parse({})).toEqual({});
  });

  it('accepts an album with no thumbnail', () => {
    const value = { ...album, thumbnailAssetId: null, thumbnailAssetInstance: null };
    expect(LINE_DATA_SCHEMAS.album.parse(value)).toEqual(value);
  });

  it.each([
    ['an id that is not a UUID', { id: 'nope' }],
    ['no owner instance', { ownerInstance: undefined }],
    ['an invalid owner instance', { ownerInstance: 'not a host' }],
    ['a repeated file', { files: [asset.files[0], { ...asset.files[0], isProgressive: true }] }],
    ['a repeated edit sequence', { edits: [asset.edits[0], { ...asset.edits[1], sequence: 0 }] }],
    ['a local original path', { originalPath: '/data/upload/photo.jpg' }],
    ['an avatar URI as the original path', { originalPath: `fedimmich://${HERE}/user/${ID}/1.png` }],
    ['a bad file path', { files: [{ ...asset.files[0], path: 'fedimmich://a.example/x/y.jpg' }] }],
    ['a checksum of the wrong size', { checksum: Buffer.alloc(32).toString('base64') }],
    ['a checksum that is not base64', { checksum: '!'.repeat(28) }],
    ['a long file name', { originalFileName: 'a'.repeat(256) }],
    ['a long city', { exif: { ...exif, city: 'a'.repeat(256) } }],
    ['long text', { exif: { ...exif, description: 'a'.repeat(10_001) } }],
    ['a date that is not ISO', { createdAt: 'yesterday' }],
    ['an unknown asset type', { type: 'HOLOGRAM' }],
    ['an archived asset', { visibility: AssetVisibility.Archive }],
    ['too many files', { files: Array.from({ length: 11 }, () => asset.files[0]) }],
    ['too many edits', { edits: Array.from({ length: 5 }, () => asset.edits[1]) }],
    ['an edit with bad parameters', { edits: [{ ...asset.edits[1], parameters: { angle: 45 } }] }],
    ['an unknown edit action', { edits: [{ ...asset.edits[1], action: 'blur' }] }],
  ])('refuses an asset with %s', (_, overrides) => {
    expect(LINE_DATA_SCHEMAS.asset.safeParse({ ...asset, ...overrides }).success).toBe(false);
  });

  it('refuses a user from an invalid instance', () => {
    expect(LINE_DATA_SCHEMAS.user.safeParse({ ...user, instance: 'not a host' }).success).toBe(false);
  });

  it.each([
    ['an unknown role', { role: 'admin' }],
    ['no instance', { instance: undefined }],
    ['an invalid instance', { instance: 'not a host' }],
  ])('refuses a member with %s', (_, overrides) => {
    expect(LINE_DATA_SCHEMAS.member.safeParse({ ...member, ...overrides }).success).toBe(false);
  });

  it('accepts a member with an inviter', () => {
    const value = { ...member, inviterId: ID, inviterInstance: HERE };
    expect(LINE_DATA_SCHEMAS.member.parse(value)).toEqual(value);
  });

  it.each([
    ['an inviter with no instance', { inviterId: ID }],
    ['an instance with no inviter', { inviterInstance: HERE }],
    ['an invalid inviter', { inviterId: 'ada', inviterInstance: HERE }],
    ['an invalid inviter instance', { inviterId: ID, inviterInstance: 'not a host' }],
    ['no inviter fields', { inviterId: undefined, inviterInstance: undefined }],
  ])('refuses a member with %s', (_, overrides) => {
    expect(LINE_DATA_SCHEMAS.member.safeParse({ ...member, ...overrides }).success).toBe(false);
  });

  it.each([
    ['a thumbnail with no instance', { thumbnailAssetInstance: null }],
    ['an instance with no thumbnail', { thumbnailAssetId: null }],
    ['an invalid thumbnail instance', { thumbnailAssetInstance: 'not a host' }],
    ['no owner', { ownerId: undefined }],
    ['an invalid owner', { ownerId: 'ada' }],
  ])('refuses an album with %s', (_, overrides) => {
    expect(LINE_DATA_SCHEMAS.album.safeParse({ ...album, ...overrides }).success).toBe(false);
  });

  it.each([
    ['no asset instance', { assetInstance: undefined }],
    ['an invalid asset instance', { assetInstance: 'not a host' }],
  ])('refuses a link with %s', (_, overrides) => {
    expect(LINE_DATA_SCHEMAS.link.safeParse({ ...link, ...overrides }).success).toBe(false);
  });

  it('accepts removals that name their instance', () => {
    const { role: _, inviterId: __, inviterInstance: ___, ...memberDelete } = member;
    expect(LINE_DATA_SCHEMAS.memberDelete.parse(memberDelete)).toEqual(memberDelete);
    expect(LINE_DATA_SCHEMAS.linkDelete.parse(link)).toEqual(link);
  });

  it('refuses removals with no instance', () => {
    expect(LINE_DATA_SCHEMAS.memberDelete.safeParse({ albumId: ID, userId: OTHER }).success).toBe(false);
    expect(LINE_DATA_SCHEMAS.linkDelete.safeParse({ albumId: ID, assetId: OTHER }).success).toBe(false);
  });

  it('accepts an asset removal that names an asset', () => {
    expect(LINE_DATA_SCHEMAS.assetDelete.parse({ assetId: ID })).toEqual({ assetId: ID });
  });

  it.each([
    ['no asset', {}],
    ['an asset that is not a uuid', { assetId: 'not-a-uuid' }],
  ])('refuses an asset removal with %s', (_, data) => {
    expect(LINE_DATA_SCHEMAS.assetDelete.safeParse(data).success).toBe(false);
  });

  it('refuses data on a control line', () => {
    expect(LINE_DATA_SCHEMAS.ack.safeParse({ extra: 1 }).success).toBe(false);
  });
});

const accepted = <T>(values: T[], toLine: (value: T) => unknown, schema: z.ZodType) =>
  values.filter((value) => schema.safeParse(toLine(value)).success);

const withEdit = (action: AssetEditAction, parameters: object) => ({
  ...asset,
  edits: [{ id: ID, sequence: 0, action, parameters }],
});

describe('enum values', () => {
  it('pins the asset types', () => {
    expect(accepted(Object.values(AssetType), (type) => ({ ...asset, type }), LINE_DATA_SCHEMAS.asset)).toEqual([
      'IMAGE',
      'VIDEO',
      'AUDIO',
      'OTHER',
    ]);
  });

  it('pins the checksum algorithms', () => {
    expect(
      accepted(
        Object.values(ChecksumAlgorithm),
        (checksumAlgorithm) => ({ ...asset, checksumAlgorithm }),
        LINE_DATA_SCHEMAS.asset,
      ),
    ).toEqual(['sha1', 'sha1-path']);
  });

  it('pins the asset visibilities', () => {
    expect(
      accepted(Object.values(AssetVisibility), (visibility) => ({ ...asset, visibility }), LINE_DATA_SCHEMAS.asset),
    ).toEqual(['timeline', 'hidden']);
  });

  it('pins the asset file types', () => {
    expect(
      accepted(
        Object.values(AssetFileType),
        (type) => ({ ...asset, files: [{ ...asset.files[0], type }] }),
        LINE_DATA_SCHEMAS.asset,
      ),
    ).toEqual(['fullsize', 'preview', 'thumbnail', 'sidecar', 'encoded_video']);
  });

  it('pins the album orders', () => {
    expect(accepted(Object.values(AssetOrder), (order) => ({ ...album, order }), LINE_DATA_SCHEMAS.album)).toEqual([
      'asc',
      'desc',
    ]);
  });

  it('pins the member roles', () => {
    expect(accepted(Object.values(AlbumUserRole), (role) => ({ ...member, role }), LINE_DATA_SCHEMAS.member)).toEqual([
      'editor',
      'owner',
      'viewer',
    ]);
  });

  it('pins the mirror axes', () => {
    expect(
      accepted(
        Object.values(MirrorAxis),
        (axis) => withEdit(AssetEditAction.Mirror, { axis }),
        LINE_DATA_SCHEMAS.asset,
      ),
    ).toEqual(['horizontal', 'vertical']);
  });

  it('pins the edit actions', () => {
    const parameters: Record<AssetEditAction, object> = {
      [AssetEditAction.Crop]: { x: 0, y: 0, width: 5, height: 5 },
      [AssetEditAction.Rotate]: { angle: 90 },
      [AssetEditAction.Mirror]: { axis: MirrorAxis.Horizontal },
    };

    expect(Object.values(AssetEditAction)).toEqual(['crop', 'rotate', 'mirror']);
    expect(
      accepted(
        Object.values(AssetEditAction),
        (action) => withEdit(action, parameters[action]),
        LINE_DATA_SCHEMAS.asset,
      ),
    ).toEqual(['crop', 'rotate', 'mirror']);
  });
});

describe('line envelope', () => {
  it('reads the ack', () => {
    expect(LineEnvelopeSchema.parse({ type: 'user', data: {}, ack: toAck('user', ID) })).toEqual({
      type: 'user',
      data: {},
      ack: { type: 'user', updateId: ID, extraId: '' },
    });
  });

  it.each([
    ['a line that is not an object', 'user'],
    ['a malformed ack', { type: 'user', data: {}, ack: 'user|nope|' }],
    ['a missing type', { data: {} }],
  ])('refuses %s', (_, line) => {
    expect(LineEnvelopeSchema.safeParse(line).success).toBe(false);
  });
});
