import z from 'zod';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { parseAck } from 'src/fedimmich/peer-sync-payload.js';
import { UUID_RE, isValidPeer, parseRemoteUri } from 'src/fedimmich/uri.js';

export class InvalidLineError extends Error {}

const hasNul = (value: unknown) => JSON.stringify(value).includes(String.raw`\u0000`);

const text = z.string().refine((value) => !value.includes('\0'), 'Contains NUL');
const uuid = z.string().regex(UUID_RE);
const date = z.iso.datetime({ offset: true });
const int = z.int32();
const bytes = z.base64().transform((value) => Buffer.from(value, 'base64'));

const UserSchema = z.object({
  id: uuid,
  instance: z.string().refine(isValidPeer, 'Invalid instance'),
  name: text,
  deletedAt: date.nullable(),
  avatar: z
    .object({
      // The avatar's file name is its time in milliseconds, so it cannot be before 1970.
      changedAt: date.refine((value) => new Date(value).getTime() >= 0, 'Before 1970'),
      extension: z.string().regex(/^[A-Za-z0-9]{1,16}$/),
    })
    .optional()
    .transform((avatar) => avatar && { changedAt: new Date(avatar.changedAt), extension: avatar.extension }),
});

const FileSchema = z.object({
  type: z.enum(AssetFileType),
  isEdited: z.boolean(),
  isProgressive: z.boolean(),
  isTransparent: z.boolean(),
  path: z.string(),
});

const EditSchema = z.object({
  id: uuid,
  sequence: int,
  action: z.enum(AssetEditAction),
  parameters: z.record(z.string(), z.unknown()).refine((value) => !hasNul(value), 'Contains NUL'),
});

const ExifSchema = z.object({
  description: text,
  exifImageWidth: int.nullable(),
  exifImageHeight: int.nullable(),
  fileSizeInByte: z.int().nullable(),
  orientation: text.nullable(),
  dateTimeOriginal: date.nullable(),
  modifyDate: date.nullable(),
  timeZone: text.nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  projectionType: text.nullable(),
  city: text.nullable(),
  state: text.nullable(),
  country: text.nullable(),
  make: text.nullable(),
  model: text.nullable(),
  lensModel: text.nullable(),
  fNumber: z.number().nullable(),
  focalLength: z.number().nullable(),
  iso: int.nullable(),
  exposureTime: text.nullable(),
  profileDescription: text.nullable(),
  rating: int.nullable(),
  fps: z.number().nullable(),
});

/** The peer of a path naming one of the asset's files; undefined for any other path. */
export const assetPathPeer = (path: string, assetId: string): string | undefined => {
  try {
    const uri = parseRemoteUri(path);
    return uri.kind === 'asset' && uri.assetId === assetId ? uri.peer : undefined;
  } catch {
    return undefined;
  }
};

const unique = <T>(items: T[], key: (item: T) => string) =>
  new Set(items.map((item) => key(item))).size === items.length;

const AssetSchema = z
  .object({
    id: uuid,
    ownerId: uuid,
    type: z.enum(AssetType),
    originalPath: z.string(),
    originalFileName: text,
    checksum: bytes,
    checksumAlgorithm: z.enum(ChecksumAlgorithm),
    thumbhash: bytes.nullable(),
    fileCreatedAt: date,
    fileModifiedAt: date,
    localDateTime: date,
    createdAt: date,
    duration: int.nullable(),
    width: int.nullable(),
    height: int.nullable(),
    visibility: z.enum([AssetVisibility.Timeline, AssetVisibility.Hidden]),
    deletedAt: date.nullable(),
    livePhotoVideoId: uuid.nullable(),
    isEdited: z.boolean(),
    files: z
      .array(FileSchema)
      .refine((files) => unique(files, (file) => `${file.type}|${file.isEdited}`), 'Repeated file'),
    exif: ExifSchema.nullable(),
    edits: z
      .array(EditSchema)
      .refine((edits) => unique(edits, (edit) => edit.id), 'Repeated edit id')
      .refine((edits) => unique(edits, (edit) => String(edit.sequence)), 'Repeated edit sequence'),
  })
  .refine(
    (asset) =>
      [asset.originalPath, ...asset.files.map((file) => file.path)].every((path) => assetPathPeer(path, asset.id)),
    'A path does not name this asset',
  );

const AlbumSchema = z.object({
  id: uuid,
  name: text,
  description: text.nullable(),
  createdAt: date,
  updatedAt: date,
  thumbnailAssetId: uuid.nullable(),
  isActivityEnabled: z.boolean(),
  order: z.enum(AssetOrder),
});

const AlbumAsset = z.object({ albumId: uuid, assetId: uuid });
const Empty = z.object({});

const DATA = {
  user: UserSchema,
  userDelete: z.object({ userId: uuid }),
  asset: AssetSchema,
  album: AlbumSchema,
  albumDelete: z.object({ albumId: uuid }),
  member: z.object({ albumId: uuid, userId: uuid, role: z.enum(AlbumUserRole) }),
  memberDelete: z.object({ albumId: uuid, userId: uuid }),
  link: AlbumAsset,
  linkDelete: AlbumAsset,
  ack: Empty,
  reset: Empty,
  complete: Empty,
} as const;

type DataSchemas = typeof DATA;

export type InboundLineType = keyof DataSchemas;

export type InboundLine = { [K in InboundLineType]: { type: K; data: z.output<DataSchemas[K]> } }[InboundLineType];

export type ParsedLine = {
  type: string;
  ack?: string;
  /** Undefined when the line is not valid; it is skipped. */
  line?: InboundLine;
  /** The line's own ID, when it has one, for logs. */
  id?: string;
};

const EnvelopeSchema = z.object({ type: z.string(), data: z.unknown(), ack: z.string().optional() });

const idOf = (data: unknown): string | undefined => {
  if (typeof data !== 'object' || data === null) {
    return;
  }
  const record = data as Record<string, unknown>;
  const id = record.id ?? record.userId ?? record.albumId;
  return typeof id === 'string' ? id.slice(0, 64) : undefined;
};

/** Throws on an envelope or ack that does not parse; any other fault leaves `line` undefined. */
export const parseLine = (value: unknown): ParsedLine => {
  const envelope = EnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    throw new InvalidLineError('Invalid sync line');
  }
  const { type, data, ack } = envelope.data;
  if (ack !== undefined) {
    parseAck(ack);
  }

  const parsed: ParsedLine = { type: type.slice(0, 64), ack, id: idOf(data) };
  if (!Object.hasOwn(DATA, type)) {
    return parsed;
  }
  const result = DATA[type as InboundLineType].safeParse(data);
  if (result.success) {
    parsed.line = { type, data: result.data } as InboundLine;
  }
  return parsed;
};
