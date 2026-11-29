import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { InvalidRemoteUriError } from 'src/fedimmich/uri.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const DATA = Buffer.from('0123456789abcdef');

const read = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

describe(DirectoryFetcher.name, () => {
  let root: string;
  let fetcher: DirectoryFetcher;
  const uri = `fedimmich://b.example/${ID}/original.jpg`;

  const place = async (relative: string, data = DATA) => {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fedimmich-peer-'));
    fetcher = new DirectoryFetcher(root);
    await place(`b.example/${ID}/original.jpg`);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('should return a whole file', async () => {
    const file = await fetcher.fetch(uri);
    expect(file.length).toBe(DATA.length);
    expect(file.totalLength).toBe(DATA.length);
    expect(await read(file.stream)).toEqual(DATA);
  });

  it('should resolve an avatar URI to the mirrored path', async () => {
    const userId = 'f0e1d2c3-b4a5-4968-8776-655443322110';
    await place(`b.example/user/${userId}/1764371000000.jpg`, Buffer.from('avatar'));
    const file = await fetcher.fetch(`fedimmich://b.example/user/${userId}/1764371000000.jpg`);
    expect(await read(file.stream)).toEqual(Buffer.from('avatar'));
  });

  it('should resolve a peer with a port to a directory with an underscore', async () => {
    await place(`b.example_2283/${ID}/original.jpg`, Buffer.from('ported'));
    const file = await fetcher.fetch(`fedimmich://b.example:2283/${ID}/original.jpg`);
    expect(await read(file.stream)).toEqual(Buffer.from('ported'));
  });

  it('should return an inclusive range', async () => {
    const file = await fetcher.fetch(uri, { start: 2, end: 5 });
    expect(file.length).toBe(4);
    expect(file.totalLength).toBe(DATA.length);
    expect(await read(file.stream)).toEqual(DATA.subarray(2, 6));
  });

  it('should read to the end of the file when the range has no end', async () => {
    const file = await fetcher.fetch(uri, { start: 10 });
    expect(file.length).toBe(DATA.length - 10);
    expect(await read(file.stream)).toEqual(DATA.subarray(10));
  });

  it('should clamp an end past the end of the file', async () => {
    const file = await fetcher.fetch(uri, { start: 10, end: 1000 });
    expect(file.length).toBe(DATA.length - 10);
    expect(file.totalLength).toBe(DATA.length);
    expect(await read(file.stream)).toEqual(DATA.subarray(10));
  });

  it('should reject a range starting at the end of the file', async () => {
    await expect(fetcher.fetch(uri, { start: DATA.length })).rejects.toBeInstanceOf(RangeError);
  });

  it('should reject a missing file with ENOENT', async () => {
    await expect(fetcher.fetch(`fedimmich://b.example/${ID}/missing.jpg`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should reject an invalid URI', async () => {
    await expect(fetcher.fetch('fedimmich://b.example/nope')).rejects.toBeInstanceOf(InvalidRemoteUriError);
  });
});
