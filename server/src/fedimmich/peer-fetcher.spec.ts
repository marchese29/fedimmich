import { Kysely } from 'kysely';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { ChecksumAlgorithm } from 'src/enum.js';
import { GrantHolder } from 'src/fedimmich/grant-holder.js';
import {
  BadGrantByPeerError,
  InstanceNotTrustedError,
  NoFileByPeerError,
  NoGrantByPeerError,
  PeerClient,
} from 'src/fedimmich/peer-client.js';
import { PeerFetcher } from 'src/fedimmich/peer-fetcher.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

const ASSET = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const ALBUM = 'f0e1d2c3-b4a5-4968-8776-655443322110';
const ORIGINAL = `fedimmich://b.example/${ASSET}/original.jpg`;
const THUMBNAIL = `fedimmich://b.example/${ASSET}/thumbnail-1.webp`;
const BYTES = 'original bytes';
const sha1 = (value: string) => createHash('sha1').update(value).digest();
const fetched = () => Promise.resolve({ stream: Readable.from([Buffer.from(BYTES)]), length: BYTES.length });

describe(PeerFetcher.name, () => {
  let grants: { get: ReturnType<typeof vi.fn>; forget: ReturnType<typeof vi.fn> };
  let assetFile: ReturnType<typeof vi.fn>;
  let avatarFile: ReturnType<typeof vi.fn>;
  let forInstance: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.fn>;

  const setup = (
    checksum = sha1(BYTES),
    checksumAlgorithm = ChecksumAlgorithm.sha1File,
    albums: { home: string | null; idAtHome: string }[] = [{ home: 'a.example', idAtHome: ALBUM }],
  ) => {
    const remoteAssets = {
      findForFetch: vi
        .fn()
        .mockResolvedValue({ localId: 'local', originalPath: ORIGINAL, checksum, checksumAlgorithm }),
      getAlbumsForFetch: vi.fn().mockResolvedValue(albums),
    };
    return new PeerFetcher(
      {} as Kysely<DB>,
      remoteAssets as unknown as RemoteAssetRepository,
      grants as unknown as GrantHolder,
      { forInstance } as unknown as PeerClient,
      { setContext: vi.fn(), warn } as unknown as LoggingRepository,
    );
  };

  beforeEach(() => {
    grants = { get: vi.fn().mockResolvedValue('grant'), forget: vi.fn() };
    assetFile = vi.fn(fetched);
    avatarFile = vi.fn(fetched);
    forInstance = vi.fn(() => ({ assetFile, avatar: avatarFile }));
    warn = vi.fn();
  });

  it('serves an original that matches its checksum', async () => {
    const { stream, length } = await setup().fetch(ORIGINAL);

    await expect(text(stream)).resolves.toBe(BYTES);
    expect(length).toBe(BYTES.length);
    expect(forInstance).toHaveBeenCalledWith('b.example');
    expect(assetFile).toHaveBeenCalledWith(ASSET, 'original.jpg', 'grant');
  });

  it('fails the stream at its end when the original does not match', async () => {
    const { stream } = await setup(sha1('other bytes')).fetch(ORIGINAL);

    await expect(text(stream)).rejects.toThrow('does not match its checksum');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does not hash an original whose checksum is of its path', async () => {
    const { stream } = await setup(sha1('other bytes'), ChecksumAlgorithm.sha1Path).fetch(ORIGINAL);

    await expect(text(stream)).resolves.toBe(BYTES);
  });

  it('does not hash a derived file', async () => {
    const { stream } = await setup(sha1('other bytes')).fetch(THUMBNAIL);

    await expect(text(stream)).resolves.toBe(BYTES);
  });

  it('forgets a grant the origin did not accept', async () => {
    assetFile.mockRejectedValueOnce(new BadGrantByPeerError('bad grant'));

    await expect(setup().fetch(ORIGINAL)).rejects.toThrow(BadGrantByPeerError);
    expect(grants.forget).toHaveBeenCalledWith('a.example', ALBUM, 'b.example');
  });

  it('fetches an asset in a local album under that album', async () => {
    const { stream } = await setup(sha1(BYTES), ChecksumAlgorithm.sha1File, [{ home: null, idAtHome: ALBUM }]).fetch(
      ORIGINAL,
    );

    await expect(text(stream)).resolves.toBe(BYTES);
    expect(grants.get).toHaveBeenCalledWith(null, ALBUM, 'b.example');
    expect(assetFile).toHaveBeenCalledWith(ASSET, 'original.jpg', 'grant');
  });

  it('tries the albums in the order the repository gives them', async () => {
    grants.get.mockRejectedValueOnce(new NoGrantByPeerError('no grant'));

    await setup(sha1(BYTES), ChecksumAlgorithm.sha1File, [
      { home: null, idAtHome: ALBUM },
      { home: 'a.example', idAtHome: ALBUM },
    ]).fetch(ORIGINAL);

    expect(grants.get.mock.calls.map(([home]) => home)).toEqual([null, 'a.example']);
  });

  it('is missing when the asset is in no album', async () => {
    await expect(setup(sha1(BYTES), ChecksumAlgorithm.sha1File, []).fetch(ORIGINAL)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(grants.get).not.toHaveBeenCalled();
  });

  describe('an avatar', () => {
    const user = '11111111-2222-4333-8444-555555555555';
    const avatar = `fedimmich://b.example/user/${user}/1700000000.jpg`;

    it('is read from the origin without a grant', async () => {
      const { stream } = await setup().fetch(avatar);

      await expect(text(stream)).resolves.toBe(BYTES);
      expect(forInstance).toHaveBeenCalledWith('b.example');
      expect(avatarFile).toHaveBeenCalledWith(user);
      expect(grants.get).not.toHaveBeenCalled();
    });

    it.each([
      ['has no such file', () => new NoFileByPeerError('no file')],
      ['is not trusted', () => new InstanceNotTrustedError('not trusted')],
    ])('is missing when the origin %s', async (_name, error) => {
      avatarFile.mockRejectedValueOnce(error());

      await expect(setup().fetch(avatar)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('propagates any other failure', async () => {
      avatarFile.mockRejectedValueOnce(new Error('boom'));

      await expect(setup().fetch(avatar)).rejects.toThrow('boom');
    });
  });
});
