import { JobStatus } from 'src/enum.js';
import { NotificationService } from 'src/services/notification.service.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { userStub } from 'test/fixtures/user.stub.js';
import { getForAlbum } from 'test/mappers.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe('notifications for shadow users', () => {
  let sut: NotificationService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(NotificationService));
    mocks.album.getById.mockResolvedValue(getForAlbum(AlbumFactory.create()));
    mocks.user.get.mockResolvedValue(userStub.user1);
    mocks.shadowUser.isShadow.mockResolvedValue(true);
  });

  it('skips album invites', async () => {
    await expect(sut.handleAlbumInvite({ id: '', recipientId: 'shadow', senderName: 'foo' })).resolves.toBe(
      JobStatus.Skipped,
    );

    expect(mocks.shadowUser.isShadow).toHaveBeenCalledWith('shadow');
    expect(mocks.notification.create).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  it('skips album updates', async () => {
    await expect(sut.handleAlbumUpdate({ id: '', recipientId: 'shadow' })).resolves.toBe(JobStatus.Skipped);

    expect(mocks.shadowUser.isShadow).toHaveBeenCalledWith('shadow');
    expect(mocks.notification.create).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  it('skips cluster group requests', async () => {
    await sut.onClusterGroupRequest({ clusterGroupId: 'group', userId: 'shadow', senderName: 'foo' });

    expect(mocks.shadowUser.isShadow).toHaveBeenCalledWith('shadow');
    expect(mocks.notification.create).not.toHaveBeenCalled();
    expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
  });
});
