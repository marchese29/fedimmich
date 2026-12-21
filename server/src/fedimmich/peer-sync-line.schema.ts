import z from 'zod';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import {
  AckSchema,
  AlbumLine,
  AssetDeleteLine,
  AssetLine,
  ExifLine,
  LinkLine,
  MemberDeleteLine,
  MemberLine,
  PeerSyncLine,
  UserLine,
} from 'src/fedimmich/peer-sync-payload.js';
import { isValidPeer, parseRemoteUri } from 'src/fedimmich/uri.js';

// Postgres refuses an index entry over about 2700 bytes.
const indexed = z.string().max(255);
const text = z.string().max(10_000);
const uuid = z.uuid();
const date = z.iso.datetime();
const peer = z.string().refine(isValidPeer, 'Invalid instance');

const remoteAssetUri = z.string().refine((value) => {
  try {
    return parseRemoteUri(value).kind === 'asset';
  } catch {
    return false;
  }
}, 'Invalid remote asset URI');

const sha1 = z.base64().refine((value) => Buffer.from(value, 'base64').length === 20, 'Invalid checksum');

const UserSchema = z.object({
  id: uuid,
  instance: peer,
  name: text,
  deletedAt: date.nullable(),
  avatar: z.object({ changedAt: date, extension: z.string().regex(/^[A-Za-z0-9]{1,16}$/) }).optional(),
}) satisfies z.ZodType<UserLine>;

const ExifSchema = z.object({
  description: text,
  exifImageWidth: z.int().nullable(),
  exifImageHeight: z.int().nullable(),
  fileSizeInByte: z.int().nullable(),
  orientation: text.nullable(),
  dateTimeOriginal: date.nullable(),
  modifyDate: date.nullable(),
  timeZone: text.nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  projectionType: text.nullable(),
  city: indexed.nullable(),
  state: text.nullable(),
  country: text.nullable(),
  make: text.nullable(),
  model: text.nullable(),
  lensModel: text.nullable(),
  fNumber: z.number().nullable(),
  focalLength: z.number().nullable(),
  iso: z.int().nullable(),
  exposureTime: text.nullable(),
  profileDescription: text.nullable(),
  rating: z.int().nullable(),
  fps: z.number().nullable(),
}) satisfies z.ZodType<ExifLine>;

const edit = <A extends AssetEditAction, P extends z.ZodType>(action: A, parameters: P) =>
  z.object({ id: uuid, sequence: z.int().min(0), action: z.literal(action), parameters });

const EditSchema = z.discriminatedUnion('action', [
  edit(
    AssetEditAction.Crop,
    z.object({ x: z.int().min(0), y: z.int().min(0), width: z.int().min(1), height: z.int().min(1) }),
  ),
  edit(
    AssetEditAction.Rotate,
    z.object({ angle: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]) }),
  ),
  edit(AssetEditAction.Mirror, z.object({ axis: z.enum(MirrorAxis) })),
]);

const isUnique = <T>(items: T[], key: (item: T) => unknown) =>
  new Set(items.map((item) => key(item))).size === items.length;

const AssetSchema = z.object({
  id: uuid,
  ownerId: uuid,
  ownerInstance: peer,
  type: z.enum(AssetType),
  originalPath: remoteAssetUri,
  originalFileName: indexed,
  checksum: sha1,
  checksumAlgorithm: z.enum(ChecksumAlgorithm),
  thumbhash: text.nullable(),
  fileCreatedAt: date,
  fileModifiedAt: date,
  localDateTime: date,
  createdAt: date,
  duration: z.number().nullable(),
  width: z.int().nullable(),
  height: z.int().nullable(),
  visibility: z.enum([AssetVisibility.Timeline, AssetVisibility.Hidden]),
  deletedAt: date.nullable(),
  livePhotoVideoId: uuid.nullable(),
  isEdited: z.boolean(),
  files: z
    .array(
      z.object({
        type: z.enum(AssetFileType),
        isEdited: z.boolean(),
        isProgressive: z.boolean(),
        isTransparent: z.boolean(),
        path: remoteAssetUri,
      }),
    )
    .max(10)
    .refine((files) => isUnique(files, (file) => `${file.type} ${file.isEdited}`), 'Repeated file'),
  exif: ExifSchema.nullable(),
  // Immich allows each action once, and a mirror once per axis.
  edits: z
    .array(EditSchema)
    .max(4)
    .refine((edits) => isUnique(edits, (edit) => edit.sequence), 'Repeated edit sequence'),
}) satisfies z.ZodType<AssetLine>;

const AlbumSchema = z
  .object({
    id: uuid,
    ownerId: uuid,
    name: text,
    description: text.nullable(),
    createdAt: date,
    updatedAt: date,
    thumbnailAssetId: uuid.nullable(),
    thumbnailAssetInstance: peer.nullable(),
    isActivityEnabled: z.boolean(),
    order: z.enum(AssetOrder),
  })
  .refine(
    (album) => (album.thumbnailAssetId === null) === (album.thumbnailAssetInstance === null),
    'Thumbnail asset and instance are null together',
  ) satisfies z.ZodType<AlbumLine>;

const albumMember = z.object({ albumId: uuid, userId: uuid });

const MemberSchema = albumMember
  .extend({
    instance: peer,
    role: z.enum(AlbumUserRole),
    inviterId: uuid.nullable(),
    inviterInstance: peer.nullable(),
  })
  .refine(
    (member) => (member.inviterId === null) === (member.inviterInstance === null),
    'Inviter and instance are null together',
  ) satisfies z.ZodType<MemberLine>;
const LinkSchema = z.object({ albumId: uuid, assetId: uuid, assetInstance: peer }) satisfies z.ZodType<LinkLine>;
const empty = z.record(z.string(), z.never());

type LineData = { [L in PeerSyncLine as L['type']]: L['data'] };

export type LineType = keyof LineData;

export const LINE_DATA_SCHEMAS: { [T in LineType]: z.ZodType<LineData[T]> } = {
  user: UserSchema,
  userDelete: z.object({ userId: uuid }),
  asset: AssetSchema,
  assetDelete: z.object({ assetId: uuid }) satisfies z.ZodType<AssetDeleteLine>,
  album: AlbumSchema,
  albumDelete: z.object({ albumId: uuid }),
  member: MemberSchema,
  memberDelete: albumMember.extend({ instance: peer }) satisfies z.ZodType<MemberDeleteLine>,
  link: LinkSchema,
  linkDelete: LinkSchema,
  ack: empty,
  reset: empty,
  complete: empty,
};

/** The parts of a line read before its type is known. */
export const LineEnvelopeSchema = z.object({ type: z.string(), data: z.unknown(), ack: AckSchema.optional() });

export const isLineType = (type: string): type is LineType => Object.hasOwn(LINE_DATA_SCHEMAS, type);
