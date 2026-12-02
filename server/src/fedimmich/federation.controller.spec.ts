import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

const HELLO = '/federation/v1/hello';

describe(FederationController.name, () => {
  let ctx: ControllerContext;
  const key = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519');
  const peerKeys = { get: vi.fn(), refresh: vi.fn() };

  const signed = async (
    method: 'GET' | 'POST',
    { body, signer = 'b.example', host = 'a.example' }: { body?: string; signer?: string; host?: string } = {},
  ) =>
    signRequest(
      { method, url: `https://${host}${HELLO}`, body: body === undefined ? undefined : Buffer.from(body) },
      { name: signer, privateKey: key.privateKey },
    );

  beforeAll(async () => {
    ctx = await controllerSetup(FederationController, [
      FederationGuard,
      { provide: PeerKeyRepository, useValue: peerKeys },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    peerKeys.get.mockReset().mockResolvedValue(key.publicKey);
    peerKeys.refresh.mockReset().mockResolvedValue(key.publicKey);
    ctx.reset();
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'b.example');
  });

  describe('GET /federation/v1/hello', () => {
    it('names this instance and the caller', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(200);
      expect(body).toEqual({ name: 'a.example', peer: 'b.example' });
      expect(peerKeys.get).toHaveBeenCalledWith('b.example');
      expect(ctx.authenticate).not.toHaveBeenCalled();
    });

    it('refuses an unsigned request', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get(HELLO);

      expect(status).toBe(401);
      expect(body).toEqual({ message: expect.any(String), code: 'bad_signature' });
    });

    it('refuses a caller off the list without reading its key', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET', { signer: 'c.example' }));

      expect(status).toBe(403);
      expect(body).toEqual({ message: expect.any(String), code: 'not_listed' });
      expect(peerKeys.get).not.toHaveBeenCalled();
      expect(peerKeys.refresh).not.toHaveBeenCalled();
    });

    it('refuses a request signed for another instance', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET', { host: 'x.example' }));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_signature');
    });

    it('accepts a request that verifies with a refetched key', async () => {
      peerKeys.get.mockResolvedValue(otherKey.publicKey);

      const { status } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(200);
      expect(peerKeys.refresh).toHaveBeenCalledWith('b.example');
    });

    it('refuses when the refetched key is the same', async () => {
      peerKeys.get.mockResolvedValue(otherKey.publicKey);
      peerKeys.refresh.mockResolvedValue(otherKey.publicKey);

      const { status } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(401);
    });

    it('refuses when the key cannot be fetched', async () => {
      peerKeys.get.mockRejectedValue(new PeerKeyError('unreachable'));

      const { status, body } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_signature');
    });

    it('refuses when the refetch fails', async () => {
      peerKeys.get.mockResolvedValue(otherKey.publicKey);
      peerKeys.refresh.mockRejectedValue(new PeerKeyError('unreachable'));

      const { status } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(401);
    });

    it('is not found when the instance has no name', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);

      const { status } = await request(ctx.getHttpServer())
        .get(HELLO)
        .set(await signed('GET'));

      expect(status).toBe(404);
    });
  });

  describe('POST /federation/v1/hello', () => {
    const payload = JSON.stringify({ greeting: 'hi' });

    it('echoes the body', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post(HELLO)
        .set(await signed('POST', { body: payload }))
        .set('Content-Type', 'application/json')
        .send(payload);

      expect(status).toBe(200);
      expect(body).toEqual({ name: 'a.example', peer: 'b.example', echo: { greeting: 'hi' } });
    });

    it('refuses a changed body', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post(HELLO)
        .set(await signed('POST', { body: payload }))
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ greeting: 'bye' }));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_signature');
    });
  });

  describe('other paths', () => {
    it('refuses another API version', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get('/federation/v2/hello');

      expect(status).toBe(400);
      expect(body).toEqual({ message: expect.any(String), code: 'unsupported_version' });
    });

    it('does not find an unknown v1 path', async () => {
      const { status } = await request(ctx.getHttpServer()).post('/federation/v1/nope');

      expect(status).toBe(404);
    });
  });
});
