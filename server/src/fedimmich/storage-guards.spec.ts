import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { RemotePathError } from 'src/fedimmich/guard.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { automock } from 'test/utils.js';

const remote = 'fedimmich://peer.example/00000000-0000-4000-8000-000000000001/a.jpg';
const remote2 = 'fedimmich://peer.example/00000000-0000-4000-8000-000000000002/b.jpg';

const logging = () => automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false });

const collect = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

const stubResolver = () => {
  const openStream = vitest.fn(() => {
    const body = Buffer.from('REMOTE-BYTES');
    return Promise.resolve({ stream: Readable.from([body]), length: body.length });
  });
  const evict = vitest.fn(() => Promise.resolve());
  return { resolver: { openStream, evict } as unknown as Resolver, openStream, evict };
};

describe('StorageRepository with remote paths', () => {
  let sut: StorageRepository;
  let openStream: ReturnType<typeof stubResolver>['openStream'];
  let evict: ReturnType<typeof stubResolver>['evict'];

  beforeEach(() => {
    const stub = stubResolver();
    ({ openStream, evict } = stub);
    sut = new StorageRepository(logging(), stub.resolver);
  });

  it.each([
    ['stat', () => sut.stat(remote)],
    ['createPlainReadStream', () => sut.createPlainReadStream(remote)],
    ['createReadStream', () => sut.createReadStream(remote)],
    ['readFile', () => sut.readFile(remote)],
    ['readJsonFile', () => sut.readJsonFile(remote)],
    ['checkFileExists', () => sut.checkFileExists(remote)],
    ['createFile', () => sut.createFile(remote, Buffer.alloc(0))],
    ['createWriteStream', () => sut.createWriteStream(remote)],
    ['createOrOverwriteFile', () => sut.createOrOverwriteFile(remote, Buffer.alloc(0))],
    ['overwriteFile', () => sut.overwriteFile(remote, Buffer.alloc(0))],
    ['utimes', () => sut.utimes(remote, new Date(), new Date())],
    ['rename source', () => sut.rename(remote, '/tmp/x')],
    ['rename target', () => sut.rename('/tmp/x', remote)],
    ['copyFile source', () => sut.copyFile(remote, '/tmp/x')],
    ['copyFile target', () => sut.copyFile('/tmp/x', remote)],
  ])('%s rejects', async (_, call) => {
    await expect(async () => call()).rejects.toThrow(RemotePathError);
  });

  it('unlink evicts the cache entry and leaves the filesystem alone', async () => {
    await sut.unlink(remote);
    expect(evict).toHaveBeenCalledWith(remote);
  });

  it('unlink of a remote path is a no-op without a resolver', async () => {
    await expect(new StorageRepository(logging()).unlink(remote)).resolves.toBeUndefined();
  });

  it('realpath passes a remote path through', async () => {
    await expect(sut.realpath(remote)).resolves.toBe(remote);
  });

  describe('createZipStream', () => {
    it('contains a local and a remote file, fetching the remote one only when read', async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'fedimmich-zip-'));
      const localPath = join(dir.path, 'local.txt');
      await writeFile(localPath, 'LOCAL-BYTES');

      const zip = sut.createZipStream();
      zip.addFile(localPath, 'local.txt');
      zip.addFile(remote, 'remote.txt');
      expect(openStream).not.toHaveBeenCalled();

      const reading = collect(zip.stream);
      await zip.finalize();
      const bytes = await reading;

      expect(openStream).toHaveBeenCalledTimes(1);
      expect(openStream).toHaveBeenCalledWith(remote);
      expect(bytes.includes('LOCAL-BYTES')).toBe(true);
      expect(bytes.includes('REMOTE-BYTES')).toBe(true);
      expect(bytes.includes('remote.txt')).toBe(true);
      expect(await readFile(localPath, 'utf8')).toBe('LOCAL-BYTES');
    });

    it('opens remote files one at a time', async () => {
      let active = 0;
      let peak = 0;
      openStream.mockImplementation(() => {
        active++;
        peak = Math.max(peak, active);
        const stream = Readable.from([Buffer.from('X')]);
        stream.on('end', () => active--);
        return Promise.resolve({ stream, length: 1 });
      });

      const zip = sut.createZipStream();
      zip.addFile(remote, 'a.txt');
      zip.addFile(remote2, 'b.txt');
      const reading = collect(zip.stream);
      await zip.finalize();
      await reading;

      expect(openStream).toHaveBeenCalledTimes(2);
      expect(peak).toBe(1);
    });

    it('throws for a remote file without a resolver', () => {
      const zip = new StorageRepository(logging()).createZipStream();
      expect(() => zip.addFile(remote, 'a.txt')).toThrow(RemotePathError);
    });
  });
});
