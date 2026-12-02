import request from 'supertest';
import { FederationAdminController } from 'src/fedimmich/federation-admin.controller.js';
import {
  InstanceNotTrustedError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerResponseError,
  PeerVersionError,
} from 'src/fedimmich/peer-client.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

describe(FederationAdminController.name, () => {
  let ctx: ControllerContext;
  const peerClient = { call: vi.fn() };

  beforeAll(async () => {
    ctx = await controllerSetup(FederationAdminController, [{ provide: PeerClient, useValue: peerClient }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    peerClient.call.mockReset();
    ctx.reset();
  });

  describe('GET /admin/fedimmich/hello/:instance', () => {
    it('returns the peer answer to an admin', async () => {
      peerClient.call.mockResolvedValue({ name: 'b.example:2283', peer: 'a.example' });

      const { status, body } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/b.example:2283');

      expect(status).toBe(200);
      expect(body).toEqual({ name: 'b.example:2283', peer: 'a.example' });
      expect(peerClient.call).toHaveBeenCalledWith('b.example:2283', { method: 'GET', path: '/hello' });
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ adminRoute: true }) }),
      );
    });

    it('refuses something that is not an instance name', async () => {
      const { status } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/B.example');

      expect(status).toBe(400);
      expect(peerClient.call).not.toHaveBeenCalled();
    });

    it.each([
      new NoInstanceNameError('This instance has no name'),
      new InstanceNotTrustedError('b.example is not on the trusted-instance list'),
      new NotListedByPeerError('b.example does not list this instance'),
      new PeerVersionError('b.example does not support federation API v1'),
      new PeerResponseError('b.example could not be reached'),
    ])('answers 400 with the reason: $message', async (error) => {
      peerClient.call.mockRejectedValue(error);

      const { status, body } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/b.example');

      expect(status).toBe(400);
      expect(body).toEqual({ message: error.message });
    });
  });
});
