import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

const HELLO = '/federation/v1/hello';

describe(FederationController.name, () => {
  let ctx: ControllerContext;
  const key = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519');
  const peerKeys = { get: vi.fn(), refresh: vi.fn() };
  const peerSync = { stream: vi.fn() };
  const grants = { issue: vi.fn() };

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
      { provide: PeerSyncService, useValue: peerSync },
      { provide: GrantService, useValue: grants },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    peerKeys.get.mockReset().mockResolvedValue(key.publicKey);
    peerKeys.refresh.mockReset().mockResolvedValue(key.publicKey);
    peerSync.stream.mockReset();
    grants.issue.mockReset();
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

  describe('POST /federation/v1/sync', () => {
    const SYNC = '/federation/v1/sync';
    const ID = '019b7a2c-8000-7000-8000-000000000000';

    const post = async (payload: string, { sign = true } = {}) => {
      const req = request(ctx.getHttpServer()).post(SYNC).set('Content-Type', 'application/json');
      if (sign) {
        req.set(
          await signRequest(
            { method: 'POST', url: `https://a.example${SYNC}`, body: Buffer.from(payload) },
            { name: 'b.example', privateKey: key.privateKey },
          ),
        );
      }
      return req.send(payload);
    };

    it('streams for the caller with the parsed cursors', async () => {
      peerSync.stream.mockImplementation((_peer, _cursors, res: Writable) => {
        res.end('{"type":"complete"}\n');
        return Promise.resolve();
      });

      const { status, headers, text } = await post(JSON.stringify({ cursors: [`user|${ID}|`] }));

      expect(status).toBe(200);
      expect(headers['content-type']).toContain('application/jsonlines+json');
      expect(text).toBe('{"type":"complete"}\n');
      expect(peerSync.stream).toHaveBeenCalledWith(
        'b.example',
        { user: { type: 'user', updateId: ID, extraId: '' } },
        expect.anything(),
      );
    });

    it('refuses a bad cursor', async () => {
      const { status } = await post(JSON.stringify({ cursors: ['user|nope|'] }));

      expect(status).toBe(400);
      expect(peerSync.stream).not.toHaveBeenCalled();
    });

    it('refuses an unsigned request', async () => {
      const { status } = await post(JSON.stringify({ cursors: [] }), { sign: false });

      expect(status).toBe(401);
      expect(peerSync.stream).not.toHaveBeenCalled();
    });
  });

  describe('POST /federation/v1/grants', () => {
    const GRANTS = '/federation/v1/grants';
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';

    const post = async (payload: string, { sign = true } = {}) => {
      const req = request(ctx.getHttpServer()).post(GRANTS).set('Content-Type', 'application/json');
      if (sign) {
        req.set(
          await signRequest(
            { method: 'POST', url: `https://a.example${GRANTS}`, body: Buffer.from(payload) },
            { name: 'b.example', privateKey: key.privateKey },
          ),
        );
      }
      return req.send(payload);
    };

    it('issues a grant to the caller', async () => {
      const issued = { grant: 'token', expiresAt: '2026-12-06T13:00:00.000Z' };
      grants.issue.mockResolvedValue(issued);

      const { status, body } = await post(JSON.stringify({ album: ALBUM, audience: 'c.example:8443' }));

      expect(status).toBe(200);
      expect(body).toEqual(issued);
      expect(grants.issue).toHaveBeenCalledWith('b.example', { album: ALBUM, audience: 'c.example:8443' });
    });

    it('refuses an album that is not a UUID', async () => {
      const { status } = await post(JSON.stringify({ album: 'nope', audience: 'c.example' }));

      expect(status).toBe(400);
      expect(grants.issue).not.toHaveBeenCalled();
    });

    it('refuses an audience that is not an instance name', async () => {
      const { status } = await post(JSON.stringify({ album: ALBUM, audience: 'https://c.example/' }));

      expect(status).toBe(400);
      expect(grants.issue).not.toHaveBeenCalled();
    });

    it('refuses an unsigned request', async () => {
      const { status } = await post(JSON.stringify({ album: ALBUM, audience: 'c.example' }), { sign: false });

      expect(status).toBe(401);
      expect(grants.issue).not.toHaveBeenCalled();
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
