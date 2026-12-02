import { BadRequestException } from '@nestjs/common';
import { ApiKeyService } from 'src/services/api-key.service.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { CliService } from 'src/services/cli.service.js';
import { ClusterGroupService } from 'src/services/cluster-group.service.js';
import { PartnerService } from 'src/services/partner.service.js';
import { SessionService } from 'src/services/session.service.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';
import { newTestService } from 'test/utils.js';

const setup = <T extends BaseService>(Service: Parameters<typeof newTestService<T>>[0]) => {
  const { sut, mocks } = newTestService(Service);
  mocks.shadowUser.isShadow.mockResolvedValue(true);
  return { sut, mocks };
};

const shadow = UserFactory.create({ password: 'immich_password' });
const auth = AuthFactory.create();

describe('shadow user guards', () => {
  it('refuses a login', async () => {
    const { sut, mocks } = setup(AuthService);
    mocks.user.getByEmail.mockResolvedValue(shadow);
    mocks.crypto.compareBcrypt.mockReturnValue(true);

    await expect(
      sut.login(
        { email: shadow.email, password: 'password' },
        { isSecure: true, clientIp: '127.0.0.1', deviceOS: '', deviceType: '', appVersion: null },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(mocks.shadowUser.isShadow).toHaveBeenCalledWith(shadow.id);
    expect(mocks.session.create).not.toHaveBeenCalled();
  });

  it('refuses a session', async () => {
    const { sut, mocks } = setup(SessionService);

    await expect(sut.create(AuthFactory.from().session().build(), {})).rejects.toBeInstanceOf(BadRequestException);

    expect(mocks.session.create).not.toHaveBeenCalled();
  });

  it('refuses an API key', async () => {
    const { sut, mocks } = setup(ApiKeyService);

    await expect(sut.create(auth, { permissions: [] })).rejects.toBeInstanceOf(BadRequestException);

    expect(mocks.apiKey.create).not.toHaveBeenCalled();
  });

  describe('admin', () => {
    it('refuses an update', async () => {
      const { sut, mocks } = setup(UserAdminService);
      mocks.user.get.mockResolvedValue(shadow);

      await expect(sut.update(auth, shadow.id, { password: 'password' })).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('refuses a delete', async () => {
      const { sut, mocks } = setup(UserAdminService);
      mocks.user.get.mockResolvedValue(shadow);

      await expect(sut.delete(auth, shadow.id, {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('refuses a restore', async () => {
      const { sut, mocks } = setup(UserAdminService);
      mocks.user.get.mockResolvedValue(shadow);

      await expect(sut.restore(auth, shadow.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.restore).not.toHaveBeenCalled();
    });

    it('refuses a preferences update', async () => {
      const { sut, mocks } = setup(UserAdminService);
      mocks.user.get.mockResolvedValue(shadow);

      await expect(sut.updatePreferences(auth, shadow.id, {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('refuses granting admin from the CLI', async () => {
      const { sut, mocks } = setup(CliService);
      mocks.user.getByEmail.mockResolvedValue(shadow);

      await expect(sut.grantAdminAccess(shadow.email)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.update).not.toHaveBeenCalled();
    });
  });

  it('refuses a partner', async () => {
    const { sut, mocks } = setup(PartnerService);
    mocks.user.get.mockResolvedValue(shadow);

    await expect(sut.create(auth, { sharedWithId: shadow.id })).rejects.toBeInstanceOf(BadRequestException);

    expect(mocks.partner.create).not.toHaveBeenCalled();
  });

  it('refuses a cluster group request', async () => {
    const { sut, mocks } = setup(ClusterGroupService);
    const clusterGroupId = newUuid();
    mocks.access.clusterGroup.checkOwnerAccess.mockResolvedValue(new Set([clusterGroupId]));
    mocks.user.get.mockResolvedValue(shadow);

    await expect(sut.createRequest(auth, clusterGroupId, { userId: shadow.id })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(mocks.clusterGroup.createRequest).not.toHaveBeenCalled();
  });
});
