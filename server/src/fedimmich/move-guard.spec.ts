import { defaults } from 'src/dtos/config.dto.js';
import { JobStatus } from 'src/enum.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { getForStorageTemplate } from 'test/mappers.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe('storage template migration of a remote asset', () => {
  let sut: StorageTemplateService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(StorageTemplateService));
    mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: true } });
    sut.onConfigInit({ newConfig: defaults });
  });

  it('does not move the file or record a move', async () => {
    const user = UserFactory.create();
    const asset = AssetFactory.from({
      originalPath: 'fedimmich://peer.example/00000000-0000-4000-8000-000000000001/a.jpg',
    })
      .owner(user)
      .exif()
      .build();
    mocks.user.get.mockResolvedValue(user);
    mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));

    await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

    expect(mocks.move.create).not.toHaveBeenCalled();
    expect(mocks.storage.mkdirSync).not.toHaveBeenCalled();
    expect(mocks.storage.rename).not.toHaveBeenCalled();
    expect(mocks.storage.copyFile).not.toHaveBeenCalled();
  });
});
