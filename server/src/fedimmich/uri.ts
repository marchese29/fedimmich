export const REMOTE_SCHEME = 'fedimmich://';

/** A directory name on disk is at most 255 bytes. */
export const MAX_PEER_LENGTH = 255;

/** A file name on disk is at most 255 bytes, and the cache prefixes a 36-character ID and a hyphen. */
export const MAX_FILE_LENGTH = 218;

export type RemoteUri =
  | { kind: 'asset'; peer: string; assetId: string; file: string }
  | { kind: 'avatar'; peer: string; userId: string; file: string };

export class InvalidRemoteUriError extends Error {}

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST = String.raw`${LABEL}(?:\.${LABEL})*`;
const PORT = '[1-9][0-9]{0,4}';
const PEER_RE = new RegExp(`^${HOST}(?::${PORT})?$`);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_PART = '[A-Za-z0-9][A-Za-z0-9_-]*';
const ASSET_FILE_RE = new RegExp(String.raw`^${FILE_PART}(?:\.${FILE_PART})*\.[A-Za-z0-9]+$`);
const AVATAR_FILE_RE = /^[0-9]+\.[A-Za-z0-9]+$/;

const isValidPeer = (peer: string): boolean => {
  if (peer.length > MAX_PEER_LENGTH || !PEER_RE.test(peer)) {
    return false;
  }
  const colon = peer.indexOf(':');
  return colon === -1 || Number(peer.slice(colon + 1)) <= 65_535;
};

const isValidAssetFile = (file: string): boolean => file.length <= MAX_FILE_LENGTH && ASSET_FILE_RE.test(file);

const isValidAvatarFile = (file: string): boolean => file.length <= MAX_FILE_LENGTH && AVATAR_FILE_RE.test(file);

const fail = (what: string): never => {
  throw new InvalidRemoteUriError(`Invalid remote URI: bad ${what}`);
};

const validate = (parts: RemoteUri): void => {
  if (!isValidPeer(parts.peer)) {
    fail('peer');
  }
  if (parts.kind === 'asset') {
    if (!UUID_RE.test(parts.assetId)) {
      fail('asset id');
    }
    if (!isValidAssetFile(parts.file)) {
      fail('file');
    }
  } else if (parts.kind === 'avatar') {
    if (!UUID_RE.test(parts.userId)) {
      fail('user id');
    }
    if (!isValidAvatarFile(parts.file)) {
      fail('file');
    }
  } else {
    fail('kind');
  }
};

/** True for anything starting with the scheme, valid or not. */
export const isRemote = (path: string): boolean => path.startsWith(REMOTE_SCHEME);

/** Parse `fedimmich://<peer>/<assetId>/<file>` or `fedimmich://<peer>/user/<userId>/<file>`. */
export const parseRemoteUri = (uri: string): RemoteUri => {
  if (!isRemote(uri)) {
    throw new InvalidRemoteUriError('Invalid remote URI: bad scheme');
  }
  const segments = uri.slice(REMOTE_SCHEME.length).split('/');
  let parts: RemoteUri;
  if (segments.length === 3) {
    parts = { kind: 'asset', peer: segments[0], assetId: segments[1], file: segments[2] };
  } else if (segments.length === 4 && segments[1] === 'user') {
    parts = { kind: 'avatar', peer: segments[0], userId: segments[2], file: segments[3] };
  } else {
    throw new InvalidRemoteUriError('Invalid remote URI: bad shape');
  }
  validate(parts);
  return parts;
};

export const buildRemoteUri = (parts: RemoteUri): string => {
  validate(parts);
  return parts.kind === 'asset'
    ? `${REMOTE_SCHEME}${parts.peer}/${parts.assetId}/${parts.file}`
    : `${REMOTE_SCHEME}${parts.peer}/user/${parts.userId}/${parts.file}`;
};

/** Directory name for a peer on disk. Hostnames cannot contain `_` (RFC 1123), so names cannot collide. */
export const peerDirName = (peer: string): string => peer.replace(':', '_');
