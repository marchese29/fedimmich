import { describe, expect, it } from 'vitest';
import {
  InvalidRemoteUriError,
  MAX_FILE_LENGTH,
  MAX_PEER_LENGTH,
  RemoteUri,
  buildRemoteUri,
  isRemote,
  parseHandle,
  parseRemoteUri,
  peerDirName,
  peerHost,
} from 'src/fedimmich/uri.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const ID2 = 'f0e1d2c3-b4a5-4968-8776-655443322110';
const asset = (peer: string, file: string) => `fedimmich://${peer}/${ID}/${file}`;
const avatar = (peer: string, file: string) => `fedimmich://${peer}/user/${ID2}/${file}`;

const peerOfLength = (length: number) => Array.from({ length }, (_, i) => ((i + 1) % 64 === 0 ? '.' : 'a')).join('');

describe('isRemote', () => {
  it.each([asset('b.example', 'original.jpg'), 'fedimmich://x'])('should be true for %s', (path) => {
    expect(isRemote(path)).toBe(true);
  });

  it.each(['/usr/src/app/upload/a.jpg', 'upload/a.jpg', '', `FEDIMMICH://b.example/${ID}/a.jpg`])(
    'should be false for %j',
    (path) => {
      expect(isRemote(path)).toBe(false);
    },
  );
});

describe('parseRemoteUri', () => {
  it('should accept an asset URI', () => {
    expect(parseRemoteUri(asset('b.example', 'original.jpg'))).toEqual({
      kind: 'asset',
      peer: 'b.example',
      assetId: ID,
      file: 'original.jpg',
    });
  });

  it('should accept an avatar URI', () => {
    expect(parseRemoteUri(avatar('b.example', '1764371000000.jpg'))).toEqual({
      kind: 'avatar',
      peer: 'b.example',
      userId: ID2,
      file: '1764371000000.jpg',
    });
  });

  it.each([
    asset('b.example:2283', 'original.jpg'),
    asset('b.example:65535', 'original.jpg'),
    asset('localhost', 'original.jpg'),
    asset('b.example', 'original.JPG'),
    asset('b.example', 'my_file-1.jpg'),
    asset('b.example', 'a.tar.gz'),
    asset('b.example', 'thumbnail-1796500000000.webp'),
    asset('b.example', 'preview-edited-1796500000000.jpeg'),
    asset('b.example', `${'a'.repeat(MAX_FILE_LENGTH - 4)}.jpg`),
    asset(peerOfLength(MAX_PEER_LENGTH), 'a.jpg'),
    avatar('b.example:2283', '1764371000000.webp'),
  ])('should accept %s', (uri) => {
    expect(() => parseRemoteUri(uri)).not.toThrow();
  });

  it.each([
    ['wrong scheme case', `FEDIMMICH://b.example/${ID}/a.jpg`],
    ['other scheme', `https://b.example/${ID}/a.jpg`],
    ['empty peer', `fedimmich:///${ID}/a.jpg`],
    ['uppercase peer', asset('B.example', 'a.jpg')],
    ['userinfo', asset('user@host', 'a.jpg')],
    ['underscore in host', asset('b_x.example', 'a.jpg')],
    ['label starting with hyphen', asset('-b.example', 'a.jpg')],
    ['label ending with hyphen', asset('b-.example', 'a.jpg')],
    ['empty label', asset('b..example', 'a.jpg')],
    ['port 0', asset('b.example:0', 'a.jpg')],
    ['port 65536', asset('b.example:65536', 'a.jpg')],
    ['port with leading zero', asset('b.example:080', 'a.jpg')],
    ['empty port', asset('b.example:', 'a.jpg')],
    ['IPv6 literal', asset('[::1]', 'a.jpg')],
    ['peer too long', asset(`${peerOfLength(MAX_PEER_LENGTH)}a`, 'a.jpg')],
    ['non-UUID id', 'fedimmich://b.example/123/a.jpg'],
    ['uppercase UUID', `fedimmich://b.example/${ID.toUpperCase()}/a.jpg`],
    ['non-UUID user id', 'fedimmich://b.example/user/123/1764371000000.jpg'],
    ['slash in file', asset('b.example', 'a/b.jpg')],
    ['backslash in file', asset('b.example', String.raw`a\b.jpg`)],
    ['percent in file', asset('b.example', 'a%20b.jpg')],
    ['space in file', asset('b.example', 'a b.jpg')],
    ['file ..', asset('b.example', '..')],
    ['file starting with dot', asset('b.example', '.jpg')],
    ['file with double dot', asset('b.example', 'a..jpg')],
    ['file ending with dot', asset('b.example', 'a.')],
    ['file without extension', asset('b.example', 'original')],
    ['file starting with hyphen', asset('b.example', '-rf.jpg')],
    ['file starting with underscore', asset('b.example', '_.jpg')],
    ['part after a dot starting with hyphen', asset('b.example', 'a.-b.jpg')],
    ['extension with hyphen', asset('b.example', 'a.j-g')],
    ['file too long', asset('b.example', `${'a'.repeat(MAX_FILE_LENGTH - 3)}.jpg`)],
    ['extra segment', `${asset('b.example', 'a.jpg')}/x`],
    ['trailing slash', `${asset('b.example', 'a.jpg')}/`],
    ['query', `${asset('b.example', 'a.jpg')}?x=1`],
    ['fragment', `${asset('b.example', 'a.jpg')}#x`],
    ['avatar file not digits', avatar('b.example', 'avatar.jpg')],
    ['avatar file without extension', avatar('b.example', '1764371000000')],
    ['avatar without file', `fedimmich://b.example/user/${ID2}`],
    ['missing everything', 'fedimmich://'],
  ])('should reject %s', (_, uri) => {
    expect(() => parseRemoteUri(uri)).toThrow(InvalidRemoteUriError);
  });
});

describe('buildRemoteUri', () => {
  it.each([asset('b.example', 'original.jpg'), avatar('b.example:2283', '1764371000000.jpg')])(
    'should round trip %s',
    (uri) => {
      expect(buildRemoteUri(parseRemoteUri(uri))).toBe(uri);
    },
  );

  it.each<RemoteUri>([
    { kind: 'asset', peer: 'b.example', assetId: ID, file: 'original.jpg' },
    { kind: 'avatar', peer: 'b.example:2283', userId: ID2, file: '1764371000000.jpg' },
  ])('should parse back what it built: %j', (parts) => {
    expect(parseRemoteUri(buildRemoteUri(parts))).toEqual(parts);
  });

  it.each<[string, RemoteUri]>([
    ['peer', { kind: 'asset', peer: 'B.example', assetId: ID, file: 'a.jpg' }],
    ['asset id', { kind: 'asset', peer: 'b.example', assetId: 'nope', file: 'a.jpg' }],
    ['asset file', { kind: 'asset', peer: 'b.example', assetId: ID, file: '../a.jpg' }],
    ['user id', { kind: 'avatar', peer: 'b.example', userId: 'nope', file: '1.jpg' }],
    ['avatar file', { kind: 'avatar', peer: 'b.example', userId: ID2, file: 'a.jpg' }],
  ])('should throw on an invalid %s', (_, parts) => {
    expect(() => buildRemoteUri(parts)).toThrow(InvalidRemoteUriError);
  });
});

describe('peerDirName', () => {
  it('should leave a host unchanged', () => {
    expect(peerDirName('b.example')).toBe('b.example');
  });

  it('should replace the colon of a port', () => {
    expect(peerDirName('b.example:2283')).toBe('b.example_2283');
  });
});

describe('parseHandle', () => {
  it.each([
    ['bob@b.example', { local: 'bob', host: 'b.example' }],
    ["Bob.Smith_1~!$&'()*+,;=-@b.example", { local: "Bob.Smith_1~!$&'()*+,;=-", host: 'b.example' }],
    ['b%C3%B6b@b.example', { local: 'b%C3%B6b', host: 'b.example' }],
  ])('should parse %s', (handle, expected) => {
    expect(parseHandle(handle)).toEqual(expected);
  });

  it.each([
    '@b.example',
    'bob@',
    'bob',
    'a@bob@b.example',
    'bob@b.example:2283',
    'bob@B.example',
    'b ob@b.example',
    'b%zzob@b.example',
    `bob@${'a'.repeat(MAX_PEER_LENGTH + 1)}`,
  ])('should reject %s', (handle) => {
    expect(parseHandle(handle)).toBeUndefined();
  });
});

describe('peerHost', () => {
  it('should drop the port', () => {
    expect(peerHost('b.example:2283')).toBe('b.example');
    expect(peerHost('b.example')).toBe('b.example');
  });
});
