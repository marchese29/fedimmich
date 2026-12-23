import { Selectable } from 'kysely';
import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import { extname } from 'node:path';
import z from 'zod';
import { columns } from 'src/database.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { thisInstanceName } from 'src/fedimmich/config.js';
import { buildRemoteUri, isRemote } from 'src/fedimmich/uri.js';
import { DB } from 'src/schema/index.js';

export const CURSOR_TYPES = [
  'user',
  'userDelete',
  'assetBackfill',
  'assetUpdate',
  'assetCreate',
  'assetDelete',
  'album',
  'albumDelete',
  'memberBackfill',
  'member',
  'memberDelete',
  'linkBackfill',
  'link',
  'linkDelete',
  'complete',
] as const;

export type CursorType = (typeof CURSOR_TYPES)[number];

export type PeerAck = { type: CursorType; updateId: string; extraId: string };

export class InvalidAckError extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const toAck = (type: CursorType, updateId: string, extraId = ''): string => `${type}|${updateId}|${extraId}`;

export const parseAck = (text: string): PeerAck => {
  const parts = text.split('|');
  if (parts.length !== 3) {
    throw new InvalidAckError(`Invalid ack: ${text}`);
  }
  const [type, updateId, extraId] = parts;
  if (!(CURSOR_TYPES as readonly string[]).includes(type)) {
    throw new InvalidAckError(`Invalid ack type: ${type}`);
  }
  if (!UUID_RE.test(updateId)) {
    throw new InvalidAckError(`Invalid ack id: ${updateId}`);
  }
  if (extraId !== '' && extraId !== 'complete' && !UUID_RE.test(extraId)) {
    throw new InvalidAckError(`Invalid ack extra id: ${extraId}`);
  }
  return { type: type as CursorType, updateId, extraId };
};

export type PeerCursors = Partial<Record<CursorType, PeerAck>>;

export const AckSchema = z.string().transform((text, ctx) => {
  try {
    return parseAck(text);
  } catch (error) {
    ctx.issues.push({ code: 'custom', message: (error as Error).message, input: text });
    return z.NEVER;
  }
});

/** A sync request body: `{ "cursors": string[] }`, at most one per type. */
export const SyncRequestSchema = z.object({ cursors: z.array(AckSchema) }).transform(({ cursors }, ctx) => {
  const result: PeerCursors = {};
  for (const ack of cursors) {
    if (result[ack.type]) {
      ctx.issues.push({ code: 'custom', message: `Repeated cursor type: ${ack.type}`, input: cursors });
      return z.NEVER;
    }
    result[ack.type] = ack;
  }
  return { cursors: result };
});

export class SyncRequestDto extends createZodDto(SyncRequestSchema) {}

/** The time in the first 48 bits of a v7 UUID. */
export const ackTime = ({ updateId }: PeerAck): Date =>
  new Date(Number.parseInt(updateId.replaceAll('-', '').slice(0, 12), 16));

type DateLike = Date | string;

const iso = (value: DateLike): string => new Date(value).toISOString();

const isoOrNull = (value: DateLike | null): string | null => (value === null ? null : iso(value));

type ExifKey = Exclude<(typeof columns.syncAssetExif)[number] extends `asset_exif.${infer K}` ? K : never, 'assetId'>;

type DateExifKey = 'dateTimeOriginal' | 'modifyDate';

export type ExifLine = Omit<Pick<Selectable<DB['asset_exif']>, ExifKey>, DateExifKey> & {
  [K in DateExifKey]: string | null;
};

export type AssetFileLine = {
  type: AssetFileType;
  isEdited: boolean;
  isProgressive: boolean;
  isTransparent: boolean;
  path: string;
};

export type AssetEditLine = { id: string; sequence: number; action: AssetEditAction; parameters: unknown };

/** `id`, `ownerId` and `livePhotoVideoId` are IDs on `ownerInstance`. */
export type AssetLine = {
  id: string;
  ownerId: string;
  ownerInstance: string;
  type: AssetType;
  originalPath: string;
  originalFileName: string;
  checksum: string;
  checksumAlgorithm: ChecksumAlgorithm;
  thumbhash: string | null;
  fileCreatedAt: string;
  fileModifiedAt: string;
  localDateTime: string;
  createdAt: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  visibility: AssetVisibility.Timeline | AssetVisibility.Hidden;
  deletedAt: string | null;
  livePhotoVideoId: string | null;
  isEdited: boolean;
  files: AssetFileLine[];
  exif: ExifLine | null;
  edits: AssetEditLine[];
};

/** `assetId` is the asset's ID on the sending instance. */
export type AssetDeleteLine = { assetId: string };

export type UserLine = {
  id: string;
  instance: string;
  name: string;
  deletedAt: string | null;
  avatar?: { changedAt: string; extension: string };
};

/** `ownerId` is the owner's ID on the home. `thumbnailAssetId` is the asset's ID on `thumbnailAssetInstance`; both are null together. */
export type AlbumLine = {
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  thumbnailAssetId: string | null;
  thumbnailAssetInstance: string | null;
  isActivityEnabled: boolean;
  order: AssetOrder;
};

/** `userId` is the user's ID on `instance`. `inviterId` is the ID on `inviterInstance` of who added the member; both are null together. */
export type MemberLine = {
  albumId: string;
  userId: string;
  instance: string;
  role: AlbumUserRole;
  inviterId: string | null;
  inviterInstance: string | null;
};

export type MemberDeleteLine = Pick<MemberLine, 'albumId' | 'userId' | 'instance'>;

/** `assetId` is the asset's ID on `assetInstance`. */
export type LinkLine = { albumId: string; assetId: string; assetInstance: string };

type Line<T extends string, D> = { type: T; data: D; ack?: string };

export type PeerSyncLine =
  | Line<'user', UserLine>
  | Line<'userDelete', { userId: string }>
  | Line<'asset', AssetLine>
  | Line<'assetDelete', AssetDeleteLine>
  | Line<'album', AlbumLine>
  | Line<'albumDelete', { albumId: string }>
  | Line<'member', MemberLine>
  | Line<'memberDelete', MemberDeleteLine>
  | Line<'link', LinkLine>
  | Line<'linkDelete', LinkLine>
  | Line<'ack', Record<string, never>>
  | Line<'reset', Record<string, never>>
  | Line<'complete', Record<string, never>>;

const FILE_NAMES: Record<AssetFileType, string> = {
  [AssetFileType.FullSize]: 'fullsize',
  [AssetFileType.Preview]: 'preview',
  [AssetFileType.Thumbnail]: 'thumbnail',
  [AssetFileType.Sidecar]: 'sidecar',
  [AssetFileType.EncodedVideo]: 'encoded-video',
};

const extension = (path: string): string | undefined => extname(path).slice(1).toLowerCase() || undefined;

const withExtension = (base: string, path: string): string | undefined => {
  const ext = extension(path);
  return ext === undefined ? undefined : `${base}.${ext}`;
};

/** The name carries the row's update time, so a regenerated file gets a new URI. */
export const remoteFileName = (
  type: AssetFileType,
  isEdited: boolean,
  path: string,
  updatedAt: string,
): string | undefined =>
  withExtension(`${FILE_NAMES[type]}${isEdited ? '-edited' : ''}-${Date.parse(updatedAt)}`, path);

const FILE_TYPES = new Map(Object.entries(FILE_NAMES).map(([type, name]) => [name, type as AssetFileType]));

const REMOTE_FILE_NAME_RE = /^([a-z-]+?)(-edited)?-[0-9]+\.[a-z0-9]+$/;

/** The type of a name made by `remoteFileName`. The time and the extension are not checked. */
export const parseRemoteFileName = (name: string): { type: AssetFileType; isEdited: boolean } | undefined => {
  const match = REMOTE_FILE_NAME_RE.exec(name);
  const type = match ? FILE_TYPES.get(match[1]) : undefined;
  return type === undefined ? undefined : { type, isEdited: match![2] !== undefined };
};

export const originalFileName = (path: string): string | undefined => withExtension('original', path);

const toRemotePath = (assetId: string, path: string, file: string | undefined) => {
  if (isRemote(path)) {
    return path;
  }
  if (file === undefined) {
    return;
  }
  const peer = thisInstanceName();
  try {
    return buildRemoteUri({ kind: 'asset', peer, assetId, file });
  } catch {
    return;
  }
};

export type UserRow = {
  id: string;
  name: string;
  profileImagePath: string;
  profileChangedAt: DateLike;
  deletedAt: DateLike | null;
  instance: string | null;
  remoteId: string | null;
};

/** A shadow user is sent under its ID on its own instance. */
export const mapUser = (row: UserRow): UserLine => {
  const line: UserLine = {
    id: row.remoteId ?? row.id,
    instance: row.instance ?? thisInstanceName(),
    name: row.name,
    deletedAt: isoOrNull(row.deletedAt),
  };
  const ext = row.instance === null && row.profileImagePath !== '' ? extension(row.profileImagePath) : undefined;
  if (ext !== undefined) {
    line.avatar = { changedAt: iso(row.profileChangedAt), extension: ext };
  }
  return line;
};

export type AssetRow = {
  id: string;
  ownerId: string;
  type: AssetType;
  originalPath: string;
  originalFileName: string;
  checksum: string;
  checksumAlgorithm: ChecksumAlgorithm;
  thumbhash: string | null;
  fileCreatedAt: DateLike;
  fileModifiedAt: DateLike;
  localDateTime: DateLike;
  createdAt: DateLike;
  duration: number | null;
  width: number | null;
  height: number | null;
  visibility: AssetVisibility;
  deletedAt: DateLike | null;
  livePhotoVideoId: string | null;
  isEdited: boolean;
  files: (AssetFileLine & { updatedAt: string })[];
  exif: (Omit<ExifLine, DateExifKey> & { [K in DateExifKey]: DateLike | null }) | null;
  edits: AssetEditLine[];
  /** Set for an asset whose owner is a user of another instance. */
  remoteId: string | null;
  ownerRemoteId: string | null;
  ownerInstance: string | null;
  livePhotoVideoRemoteId: string | null;
};

/** A remote asset is sent under its IDs on its owner's instance, and its paths as they are. */
export const mapAsset = (row: AssetRow): AssetLine | undefined => {
  const originalPath = toRemotePath(row.id, row.originalPath, originalFileName(row.originalPath));
  if (originalPath === undefined) {
    return;
  }

  const files: AssetFileLine[] = [];
  for (const file of row.files) {
    const name = remoteFileName(file.type, file.isEdited, file.path, file.updatedAt);
    const path = toRemotePath(row.id, file.path, name);
    if (path !== undefined) {
      files.push({
        type: file.type,
        isEdited: file.isEdited,
        isProgressive: file.isProgressive,
        isTransparent: file.isTransparent,
        path,
      });
    }
  }

  return {
    id: row.remoteId ?? row.id,
    ownerId: row.ownerRemoteId ?? row.ownerId,
    ownerInstance: row.ownerInstance ?? thisInstanceName(),
    type: row.type,
    originalPath,
    originalFileName: row.originalFileName,
    checksum: row.checksum,
    checksumAlgorithm: row.checksumAlgorithm,
    thumbhash: row.thumbhash,
    fileCreatedAt: iso(row.fileCreatedAt),
    fileModifiedAt: iso(row.fileModifiedAt),
    localDateTime: iso(row.localDateTime),
    createdAt: iso(row.createdAt),
    duration: row.duration,
    width: row.width,
    height: row.height,
    visibility: row.visibility === AssetVisibility.Hidden ? AssetVisibility.Hidden : AssetVisibility.Timeline,
    deletedAt: isoOrNull(row.deletedAt),
    livePhotoVideoId: row.livePhotoVideoRemoteId ?? row.livePhotoVideoId,
    isEdited: row.isEdited,
    files,
    exif: row.exif && {
      ...row.exif,
      dateTimeOriginal: isoOrNull(row.exif.dateTimeOriginal),
      modifyDate: isoOrNull(row.exif.modifyDate),
    },
    edits: row.edits.map(({ id, sequence, action, parameters }) => ({ id, sequence, action, parameters })),
  };
};

/** The lines of an asset as `writeAsset` sends them: its video half's, when there is one, then its own. None when its original cannot be named. */
export const assetLinesOf = (row: AssetRow & { livePhotoVideo?: AssetRow | null }): AssetLine[] => {
  const line = mapAsset(row);
  if (!line) {
    return [];
  }
  const video = row.livePhotoVideo && mapAsset(row.livePhotoVideo);
  return video ? [video, line] : [line];
};

export type AlbumRow = {
  id: string;
  ownerId: string;
  albumName: string;
  description: string | null;
  createdAt: DateLike;
  updatedAt: DateLike;
  albumThumbnailAssetId: string | null;
  isActivityEnabled: boolean;
  order: AssetOrder;
  /** Set when the thumbnail is a remote asset. */
  thumbnailRemoteId: string | null;
  thumbnailInstance: string | null;
};

export const mapAlbum = (row: AlbumRow): AlbumLine => {
  const thumbnail = row.albumThumbnailAssetId;
  return {
    id: row.id,
    ownerId: row.ownerId,
    name: row.albumName,
    description: row.description,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    thumbnailAssetId: thumbnail && (row.thumbnailRemoteId ?? thumbnail),
    thumbnailAssetInstance: thumbnail && (row.thumbnailInstance ?? thisInstanceName()),
    isActivityEnabled: row.isActivityEnabled,
    order: row.order,
  };
};
