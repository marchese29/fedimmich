import request from 'supertest';
import { FederationAdminController } from 'src/fedimmich/federation-admin.controller.js';
import {
  BadGrantByPeerError,
  InstanceNotTrustedError,
  NoFileByPeerError,
  NoGrantByPeerError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerResponseError,
  PeerVersionError,
} from 'src/fedimmich/peer-client.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

describe(FederationAdminController.name, () => {
  let ctx: ControllerContext;
  const routes = { hello: vi.fn(), helloGrant: vi.fn(), grant: vi.fn() };
  const peerClient = { forInstance: vi.fn(() => routes) };

  const grant = (query: Record<string, string>, instance = 'b.example') =>
    request(ctx.getHttpServer()).get(`/admin/fedimmich/grant/${instance}`).query(query);

  const helloGrant = (query: Record<string, string>, instance = 'b.example') =>
    request(ctx.getHttpServer()).get(`/admin/fedimmich/hello-grant/${instance}`).query(query);

  beforeAll(async () => {
    ctx = await controllerSetup(FederationAdminController, [{ provide: PeerClient, useValue: peerClient }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    peerClient.forInstance.mockClear();
    for (const route of Object.values(routes)) {
      route.mockReset();
    }
    ctx.reset();
  });

  describe('GET /admin/fedimmich/hello/:instance', () => {
    it('returns the peer answer to an admin', async () => {
      routes.hello.mockResolvedValue({ name: 'b.example:2283', peer: 'a.example' });

      const { status, body } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/b.example:2283');

      expect(status).toBe(200);
      expect(body).toEqual({ name: 'b.example:2283', peer: 'a.example' });
      expect(peerClient.forInstance).toHaveBeenCalledWith('b.example:2283');
      expect(routes.hello).toHaveBeenCalledOnce();
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ adminRoute: true }) }),
      );
    });

    it('refuses something that is not an instance name', async () => {
      const { status } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/B.example');

      expect(status).toBe(400);
      expect(peerClient.forInstance).not.toHaveBeenCalled();
    });

    it.each([
      new NoInstanceNameError('This instance has no name'),
      new InstanceNotTrustedError('b.example is not on the trusted-instance list'),
      new NotListedByPeerError('b.example does not list this instance'),
      new PeerVersionError('b.example does not support federation API v1'),
      new PeerResponseError('b.example could not be reached'),
    ])('answers 400 with the reason: $message', async (error) => {
      routes.hello.mockRejectedValue(error);

      const { status, body } = await request(ctx.getHttpServer()).get('/admin/fedimmich/hello/b.example');

      expect(status).toBe(400);
      expect(body).toEqual({ message: error.message });
    });
  });

  describe('GET /admin/fedimmich/grant/:instance', () => {
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';

    it('asks the peer for a grant and returns its answer to an admin', async () => {
      const issued = { grant: 'token', expiresAt: '2026-12-06T13:00:00.000Z' };
      routes.grant.mockResolvedValue(issued);

      const { status, body } = await grant({ album: ALBUM, audience: 'c.example:2283' });

      expect(status).toBe(200);
      expect(body).toEqual(issued);
      expect(peerClient.forInstance).toHaveBeenCalledWith('b.example');
      expect(routes.grant).toHaveBeenCalledWith(ALBUM, 'c.example:2283');
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ adminRoute: true }) }),
      );
    });

    it.each([
      [{ album: 'nope', audience: 'c.example' }, 'b.example'],
      [{ album: ALBUM, audience: 'C.example' }, 'b.example'],
      [{ audience: 'c.example' }, 'b.example'],
      [{ album: ALBUM, audience: 'c.example' }, 'B.example'],
    ])('refuses a malformed request (%#)', async (query, instance) => {
      const { status } = await grant(query, instance);

      expect(status).toBe(400);
      expect(peerClient.forInstance).not.toHaveBeenCalled();
    });

    it('answers 400 when the peer issues no grant', async () => {
      const error = new NoGrantByPeerError('b.example issued no grant (no_grant)');
      routes.grant.mockRejectedValue(error);

      const { status, body } = await grant({ album: ALBUM, audience: 'c.example' });

      expect(status).toBe(400);
      expect(body).toEqual({ message: error.message });
    });

    it('answers 400 for any peer error, such as a missing file', async () => {
      const error = new NoFileByPeerError('b.example has no such file');
      routes.grant.mockRejectedValue(error);

      const { status, body } = await grant({ album: ALBUM, audience: 'c.example' });

      expect(status).toBe(400);
      expect(body).toEqual({ message: error.message });
    });
  });

  describe('GET /admin/fedimmich/hello-grant/:instance', () => {
    it('presents the grant and returns the peer answer to an admin', async () => {
      const answer = { name: 'b.example', holder: 'c.example', issuer: 'a.example', album: 'x' };
      routes.helloGrant.mockResolvedValue(answer);

      const { status, body } = await helloGrant({ grant: 'token' });

      expect(status).toBe(200);
      expect(body).toEqual(answer);
      expect(peerClient.forInstance).toHaveBeenCalledWith('b.example');
      expect(routes.helloGrant).toHaveBeenCalledWith('token');
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ adminRoute: true }) }),
      );
    });

    it.each([
      [{}, 'b.example'],
      [{ grant: 'token' }, 'B.example'],
    ])('refuses a malformed request (%#)', async (query, instance) => {
      const { status } = await helloGrant(query, instance);

      expect(status).toBe(400);
      expect(peerClient.forInstance).not.toHaveBeenCalled();
    });

    it('answers 400 when the peer does not accept the grant', async () => {
      const error = new BadGrantByPeerError('b.example did not accept the grant (bad_grant)');
      routes.helloGrant.mockRejectedValue(error);

      const { status, body } = await helloGrant({ grant: 'token' });

      expect(status).toBe(400);
      expect(body).toEqual({ message: error.message });
    });
  });
});
