import { BadRequestException } from '@nestjs/common';
import { AssetIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { SharedLinkType } from 'src/enum.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { SharedLinkFactory } from 'test/factories/shared-link.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForSharedLink } from 'test/mappers.js';
import { newTestService } from 'test/utils.js';

const auth = authStub.admin;

const setup = () => {
  const { sut, mocks } = newTestService(SharedLinkService);
  mocks.remoteContentRepository.isShadowAlbum.mockResolvedValue(false);
  mocks.remoteContentRepository.remoteAssetIds.mockResolvedValue(new Set());
  return { sut, mocks };
};

describe('shared link refusal', () => {
  it('refuses a link to a shadow album', async () => {
    const { sut, mocks } = setup();
    const album = AlbumFactory.create();
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    mocks.remoteContentRepository.isShadowAlbum.mockResolvedValue(true);

    await expect(sut.create(auth, { type: SharedLinkType.Album, albumId: album.id })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(mocks.sharedLink.create).not.toHaveBeenCalled();
  });

  it('refuses a link to a remote asset', async () => {
    const { sut, mocks } = setup();
    const asset = AssetFactory.create();
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
    mocks.remoteContentRepository.remoteAssetIds.mockResolvedValue(new Set([asset.id]));

    await expect(sut.create(auth, { type: SharedLinkType.Individual, assetIds: [asset.id] })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(mocks.sharedLink.create).not.toHaveBeenCalled();
  });

  it('refuses a remote asset added to a link, and adds a local one', async () => {
    const { sut, mocks } = setup();
    const remote = AssetFactory.create();
    const local = AssetFactory.create();
    const sharedLink = SharedLinkFactory.from()
      .asset(AssetFactory.create(), (builder) => builder.exif())
      .build();
    mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
    mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));
    mocks.access.asset.checkOwnerAccess.mockImplementation((_, ids) => Promise.resolve(new Set(ids)));
    mocks.remoteContentRepository.remoteAssetIds.mockResolvedValue(new Set([remote.id]));

    await expect(sut.addAssets(auth, sharedLink.id, { assetIds: [remote.id, local.id] })).resolves.toEqual([
      { assetId: remote.id, success: false, error: AssetIdErrorReason.NO_PERMISSION },
      { assetId: local.id, success: true },
    ]);

    expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([local.id]), false);
  });

  it('still links a local album and local assets', async () => {
    const { sut, mocks } = setup();
    const album = AlbumFactory.from().asset().build();
    const sharedLink = SharedLinkFactory.from().album(album).build();
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

    await expect(sut.create(auth, { type: SharedLinkType.Album, albumId: album.id })).resolves.toBeDefined();
  });
});
