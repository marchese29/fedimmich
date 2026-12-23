import { Writable } from 'node:stream';
import { RemotePathError } from 'src/fedimmich/guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { automock } from 'test/utils.js';

const remote = 'fedimmich://peer.example/00000000-0000-4000-8000-000000000001/a.jpg';
const local = '/data/upload/a.jpg';

const logging = () => automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false });

describe('processing repositories reject remote paths', () => {
  describe(MediaRepository.name, () => {
    const sut = new MediaRepository(logging());
    const options = {} as never;

    it.each([
      ['getEmbeddedImages', () => sut.getEmbeddedImages(remote, [])],
      ['writeExif', () => sut.writeExif({}, remote)],
      ['copyTagGroup source', () => sut.copyTagGroup('XMP', remote, local)],
      ['copyTagGroup target', () => sut.copyTagGroup('XMP', local, remote)],
      ['decodeImage', () => sut.decodeImage(remote, options)],
      ['getImageMetadata', () => sut.getImageMetadata(remote)],
      ['generateThumbnail', () => sut.generateThumbnail({} as never, options, remote)],
      ['probe', () => sut.probe(remote)],
      ['probePackets', () => sut.probePackets(remote, 0)],
      ['transcode input', () => sut.transcode(remote, local, options)],
      ['transcode output', () => sut.transcode(local, remote, options)],
    ])('%s', async (_, call) => {
      await expect(async () => call()).rejects.toThrow(RemotePathError);
    });

    it('transcode with a stream output still rejects a remote input', async () => {
      await expect(async () => sut.transcode(remote, new Writable(), options)).rejects.toThrow(RemotePathError);
    });
  });

  describe(MetadataRepository.name, () => {
    const sut = new MetadataRepository(logging());

    afterAll(() => sut.teardown());

    it.each([
      ['readTags', () => sut.readTags(remote)],
      ['extractBinaryTag', () => sut.extractBinaryTag(remote, 'PreviewImage')],
      ['writeTags', () => sut.writeTags(remote, {})],
    ])('%s', async (_, call) => {
      await expect(async () => call()).rejects.toThrow(RemotePathError);
    });
  });

  describe(MachineLearningRepository.name, () => {
    const sut = new MachineLearningRepository(logging());
    const ocrOptions = { modelName: 'm', minDetectionScore: 0.5, minRecognitionScore: 0.5, maxResolution: 736 };

    it.each([
      ['detectFaces', () => sut.detectFaces(remote, { modelName: 'm', minScore: 0.5 })],
      ['encodeImage', () => sut.encodeImage(remote, { modelName: 'm' } as never)],
      ['ocr', () => sut.ocr(remote, ocrOptions)],
    ])('%s', async (_, call) => {
      await expect(call()).rejects.toThrow(RemotePathError);
    });
  });
});
