import { Kysely } from 'kysely';
import { AssetFileType, AssetType } from 'src/enum.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REMOTE_PATH = 'fedimmich://peer.example/00000000-0000-4000-8000-000000000001/a.mp4';
const REMOTE_PREVIEW = 'fedimmich://peer.example/00000000-0000-4000-8000-000000000001/a-preview.jpeg';

const embedding = JSON.stringify(Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0)));

let defaultDatabase: Kysely<DB>;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const setup = async ({ withEmbeddings = false } = {}) => {
  const { ctx } = newMediumService(BaseService, {
    database: defaultDatabase,
    real: [SearchRepository],
    mock: [LoggingRepository],
  });
  const { user } = await ctx.newUser();

  // Shaped to match every job stream, unforced as well as forced.
  const newAsset = async (originalPath: string, previewPath: string) => {
    const { asset } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video, originalPath });
    await ctx.newExif({ assetId: asset.id, make: 'Canon' });
    await ctx.newJobStatus({ assetId: asset.id });
    await ctx.database
      .updateTable('asset_job_status')
      .set({ metadataExtractedAt: null, facesRecognizedAt: null, duplicatesDetectedAt: null })
      .where('assetId', '=', asset.id)
      .execute();
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: previewPath });
    return asset;
  };

  const local = await newAsset(`/data/upload/${user.id}/local.mp4`, `/data/thumbs/${user.id}/local-preview.jpeg`);
  const remote = await newAsset(REMOTE_PATH, REMOTE_PREVIEW);
  if (withEmbeddings) {
    const searchRepository = ctx.get(SearchRepository);
    await searchRepository.upsert(local.id, embedding);
    await searchRepository.upsert(remote.id, embedding);
  }

  return { ctx, user, local, remote, jobs: ctx.get(AssetJobRepository), integrity: ctx.get(IntegrityRepository) };
};

const column = async <K extends string>(stream: AsyncIterableIterator<Record<K, string | null>>, key: K) => {
  const rows = await Array.fromAsync(stream);
  return rows.map((row) => row[key]);
};

const ids = (stream: AsyncIterableIterator<{ id: string }>) => column(stream, 'id');

type Jobs = AssetJobRepository;
const streams: [string, (jobs: Jobs, force: boolean) => AsyncIterableIterator<{ id: string }>][] = [
  ['streamForThumbnailJob', (jobs, force) => jobs.streamForThumbnailJob({ force, fullsizeEnabled: false })],
  ['streamForSearchDuplicates', (jobs, force) => jobs.streamForSearchDuplicates(force)],
  ['streamForEncodeClip', (jobs, force) => jobs.streamForEncodeClip(force)],
  ['streamForVideoConversion', (jobs, force) => jobs.streamForVideoConversion(force)],
  ['streamForMetadataExtraction', (jobs, force) => jobs.streamForMetadataExtraction(force)],
  ['streamForStorageTemplateJob', (jobs) => jobs.streamForStorageTemplateJob()],
  ['streamForSidecar', (jobs, force) => jobs.streamForSidecar(force)],
  ['streamForDetectFacesJob', (jobs, force) => jobs.streamForDetectFacesJob(force)],
  ['streamForOcrJob', (jobs, force) => jobs.streamForOcrJob(force)],
  ['streamForMigrationJob', (jobs) => jobs.streamForMigrationJob()],
];

describe('job predicates for remote assets', () => {
  describe.each([true, false])('force: %s', (force) => {
    it.each(streams)('%s skips a remote asset and keeps a local one', async (name, stream) => {
      const { local, remote, jobs } = await setup({ withEmbeddings: name === 'streamForSearchDuplicates' });

      const selected = await ids(stream(jobs, force));

      expect(selected).toContain(local.id);
      expect(selected).not.toContain(remote.id);
    });
  });

  it('streamForDeletedJob skips a trashed remote asset and selects a trashed local one', async () => {
    const { ctx, user, jobs } = await setup();
    const deletedAt = new Date('2020-01-01');
    const { asset: remote } = await ctx.newAsset({ ownerId: user.id, originalPath: REMOTE_PATH, deletedAt });
    const { asset: local } = await ctx.newAsset({ ownerId: user.id, deletedAt });

    const selected = await ids(jobs.streamForDeletedJob(new Date()));

    expect(selected).toContain(local.id);
    expect(selected).not.toContain(remote.id);
  });

  describe('integrity streams', () => {
    it('streamAssetPathsForMissingFiles skips remote asset and asset_file rows', async () => {
      const { local, remote, integrity } = await setup();

      const rows = await Array.fromAsync(integrity.streamAssetPathsForMissingFiles());
      const paths = rows.map(({ path }) => path);

      expect(paths).toContain(local.originalPath);
      expect(paths).not.toContain(remote.originalPath);
      expect(paths).not.toContain(REMOTE_PREVIEW);
    });

    it('streamAssetChecksums skips a remote asset', async () => {
      const { local, remote, integrity } = await setup();

      const rows = await Array.fromAsync(integrity.streamAssetChecksums());
      const assetIds = rows.map(({ assetId }) => assetId);

      expect(assetIds).toContain(local.id);
      expect(assetIds).not.toContain(remote.id);
    });

    it('streamAllAssetPaths and streamAllAssetFilePaths skip remote paths', async () => {
      const { local, integrity } = await setup();

      const assetPaths = await column(integrity.streamAllAssetPaths(), 'originalPath');
      const filePaths = await column(integrity.streamAllAssetFilePaths(), 'path');

      expect(assetPaths).toContain(local.originalPath);
      expect(assetPaths).not.toContain(REMOTE_PATH);
      expect(filePaths).not.toContain(REMOTE_PREVIEW);
    });
  });
});
