import { KeyObject, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import request from 'supertest';
import { CacheControl } from 'src/enum.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { signGrant } from 'src/fedimmich/grant.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

const HELLO = '/federation/v1/hello';

describe(FederationController.name, () => {
  let ctx: ControllerContext;
  const key = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519');
  const peerKeys = { get: vi.fn(), refresh: vi.fn(), withKey: PeerKeyRepository.prototype.withKey };
  const peerSync = { stream: vi.fn() };
  const grants = { issue: vi.fn() };
  const instanceKeys = { getOrCreate: vi.fn() };
  const assetFiles = { getFileForGrant: vi.fn() };
  const peerWrites = {
    updateAlbum: vi.fn(),
    removeAlbumAssets: vi.fn(),
    addAlbumAssets: vi.fn(),
    addAlbumMembers: vi.fn(),
    removeAlbumMember: vi.fn(),
    updateAlbumMember: vi.fn(),
  };

  const peerActivities = { search: vi.fn(), statistics: vi.fn(), create: vi.fn(), delete: vi.fn() };

  const signed = async (
    method: 'GET' | 'POST',
    { body, signer = 'b.example', host = 'a.example' }: { body?: string; signer?: string; host?: string } = {},
  ) =>
    signRequest(
      { method, url: `https://${host}${HELLO}`, body: body === undefined ? undefined : Buffer.from(body) },
      { name: signer, privateKey: key.privateKey },
    );

  const sendWrite = async (method: 'POST' | 'PATCH', path: string, body: object) => {
    const payload = JSON.stringify(body);
    const server = request(ctx.getHttpServer());
    const req = method === 'POST' ? server.post(path) : server.patch(path);
    req.set('Content-Type', 'application/json');
    req.set(
      await signRequest(
        { method, url: `https://a.example${path}`, body: Buffer.from(payload) },
        { name: 'b.example', privateKey: key.privateKey },
      ),
    );
    return req.send(payload);
  };

  beforeAll(async () => {
    ctx = await controllerSetup(FederationController, [
      FederationGuard,
      GrantGuard,
      { provide: PeerKeyRepository, useValue: peerKeys },
      { provide: InstanceKeyRepository, useValue: instanceKeys },
      { provide: PeerSyncService, useValue: peerSync },
      { provide: GrantService, useValue: grants },
      { provide: PeerAssetFileService, useValue: assetFiles },
      { provide: PeerAvatarService, useValue: { getAvatar: vi.fn() } },
      { provide: PeerWriteService, useValue: peerWrites },
      { provide: PeerActivityService, useValue: peerActivities },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    peerKeys.get.mockReset().mockResolvedValue(key.publicKey);
    peerKeys.refresh.mockReset().mockResolvedValue(key.publicKey);
    peerSync.stream.mockReset();
    grants.issue.mockReset();
    instanceKeys.getOrCreate.mockReset();
    for (const write of [...Object.values(peerWrites), ...Object.values(peerActivities)]) {
      write.mockReset();
    }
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

    it('refuses a body whose bytes were not kept', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post(HELLO)
        .set(await signed('POST'))
        .set('Content-Type', 'text/plain')
        .send(payload);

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

  describe('GET /federation/v1/hello/grant', () => {
    const HELLO_GRANT = '/federation/v1/hello/grant';
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
    const issuerKey = generateKeyPairSync('ed25519');
    const holderKey = generateKeyPairSync('ed25519');
    const keys: Record<string, KeyObject> = { 'b.example': issuerKey.publicKey, 'c.example': holderKey.publicKey };

    const issue = (
      overrides: Partial<{ issuer: string; audience: string; holder: string; now: Date }> = {},
      privateKey = issuerKey.privateKey,
    ) =>
      signGrant(
        { issuer: 'b.example', audience: 'a.example', holder: 'c.example', album: ALBUM, ...overrides },
        privateKey,
        overrides.now,
      ).then(({ token }) => token);

    const get = async (grant?: string, { signer = 'c.example', privateKey = holderKey.privateKey } = {}) => {
      const req = request(ctx.getHttpServer())
        .get(HELLO_GRANT)
        .set(
          await signRequest({ method: 'GET', url: `https://a.example${HELLO_GRANT}` }, { name: signer, privateKey }),
        );
      return grant === undefined ? req : req.set('Fedimmich-Grant', grant);
    };

    beforeEach(() => {
      peerKeys.get.mockImplementation((instance: string) => Promise.resolve(keys[instance]));
      peerKeys.refresh.mockImplementation((instance: string) => Promise.resolve(keys[instance]));
    });

    it('admits the holder, which is not on the list', async () => {
      const { status, body } = await get(await issue());

      expect(status).toBe(200);
      expect(body).toEqual({ name: 'a.example', holder: 'c.example', issuer: 'b.example', album: ALBUM });
      expect(peerKeys.get).toHaveBeenCalledWith('b.example');
      expect(peerKeys.get).toHaveBeenCalledWith('c.example');
      expect(ctx.authenticate).not.toHaveBeenCalled();
    });

    it('refuses a request without a grant', async () => {
      const { status, body } = await get();

      expect(status).toBe(401);
      expect(body).toEqual({ message: expect.any(String), code: 'bad_grant' });
      expect(peerKeys.get).not.toHaveBeenCalled();
    });

    it('refuses a grant that is not a JWT', async () => {
      const { status, body } = await get('nope');

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
      expect(peerKeys.get).not.toHaveBeenCalled();
    });

    it('refuses an issuer off the list without reading a key', async () => {
      const { status, body } = await get(await issue({ issuer: 'x.example' }));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
      expect(peerKeys.get).not.toHaveBeenCalled();
      expect(peerKeys.refresh).not.toHaveBeenCalled();
    });

    it('refuses a grant that does not verify', async () => {
      const { status, body } = await get(await issue({}, otherKey.privateKey));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
      expect(peerKeys.refresh).toHaveBeenCalledWith('b.example');
      expect(peerKeys.get).not.toHaveBeenCalledWith('c.example');
    });

    it('accepts a grant that verifies with a refetched issuer key', async () => {
      peerKeys.get.mockImplementation((instance: string) =>
        Promise.resolve(instance === 'b.example' ? otherKey.publicKey : keys[instance]),
      );

      const { status } = await get(await issue());

      expect(status).toBe(200);
      expect(peerKeys.refresh).toHaveBeenCalledWith('b.example');
    });

    it('refuses a grant for another audience without a refetch', async () => {
      const { status, body } = await get(await issue({ audience: 'x.example' }));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
      expect(peerKeys.refresh).not.toHaveBeenCalled();
    });

    it('refuses an expired grant', async () => {
      const { status, body } = await get(await issue({ now: new Date(Date.now() - 2 * 60 * 60 * 1000) }));

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
    });

    it('refuses when the issuer key cannot be fetched', async () => {
      peerKeys.get.mockRejectedValue(new PeerKeyError('unreachable'));

      const { status, body } = await get(await issue());

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
    });

    it('refuses a request not signed as the holder without reading its key', async () => {
      const { status, body } = await get(await issue(), { signer: 'b.example', privateKey: issuerKey.privateKey });

      expect(status).toBe(401);
      expect(body.code).toBe('bad_signature');
      expect(peerKeys.get).not.toHaveBeenCalledWith('c.example');
    });

    it('refuses a request signature that does not verify', async () => {
      const { status, body } = await get(await issue(), { privateKey: otherKey.privateKey });

      expect(status).toBe(401);
      expect(body.code).toBe('bad_signature');
      expect(peerKeys.refresh).toHaveBeenCalledWith('c.example');
    });

    it('verifies its own grant with its own key', async () => {
      const own = generateKeyPairSync('ed25519');
      instanceKeys.getOrCreate.mockResolvedValue(own);

      const { status, body } = await get(await issue({ issuer: 'a.example' }, own.privateKey));

      expect(status).toBe(200);
      expect(body.issuer).toBe('a.example');
      expect(peerKeys.get).not.toHaveBeenCalledWith('a.example');
    });

    it('is not found when the instance has no name', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);

      const { status } = await get(await issue());

      expect(status).toBe(404);
    });
  });

  describe('PATCH /federation/v1/albums/:id', () => {
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
    const USER = '6f0c3a52-2b1e-4d8e-9a77-0c5b1d2e3f40';
    const path = `/federation/v1/albums/${ALBUM}`;

    const patch = async (body: object, { sign = true } = {}) => {
      const payload = JSON.stringify(body);
      const req = request(ctx.getHttpServer()).patch(path).set('Content-Type', 'application/json');
      if (sign) {
        req.set(
          await signRequest(
            { method: 'PATCH', url: `https://a.example${path}`, body: Buffer.from(payload) },
            { name: 'b.example', privateKey: key.privateKey },
          ),
        );
      }
      return req.send(payload);
    };

    it('passes the caller, album and write to the service', async () => {
      const write = { userId: USER, name: 'Trip', description: null };

      const { status } = await patch(write);

      expect(status).toBe(204);
      expect(peerWrites.updateAlbum).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it.each([
      ['no user', { name: 'Trip' }],
      ['a thumbnail without its instance', { userId: USER, thumbnailAssetId: ALBUM }],
      ['an unknown order', { userId: USER, order: 'sideways' }],
    ])('refuses %s', async (_, body) => {
      const { status } = await patch(body);

      expect(status).toBe(400);
      expect(peerWrites.updateAlbum).not.toHaveBeenCalled();
    });

    it('refuses an unsigned request', async () => {
      const { status } = await patch({ userId: USER }, { sign: false });

      expect(status).toBe(401);
      expect(peerWrites.updateAlbum).not.toHaveBeenCalled();
    });
  });

  describe('album removals and member roles', () => {
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
    const USER = '6f0c3a52-2b1e-4d8e-9a77-0c5b1d2e3f40';
    const member = { userId: USER, instance: 'c.example' };
    const asset = { assetId: USER, assetInstance: 'c.example' };
    const assets = `/federation/v1/albums/${ALBUM}/assets/remove`;
    const additions = `/federation/v1/albums/${ALBUM}/assets`;
    const removal = `/federation/v1/albums/${ALBUM}/members/remove`;
    const members = `/federation/v1/albums/${ALBUM}/members`;

    it('passes an asset removal on', async () => {
      const write = { userId: USER, assets: [asset] };

      const { status } = await sendWrite('POST', assets, write);

      expect(status).toBe(204);
      expect(peerWrites.removeAlbumAssets).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes an asset addition on and answers with the results', async () => {
      const write = { userId: USER, assets: [asset], lines: [] };
      const answer = { results: [{ success: false, error: 'not_found' }] };
      peerWrites.addAlbumAssets.mockResolvedValue(answer);

      const { status, body } = await sendWrite('POST', additions, write);

      expect(status).toBe(200);
      expect(body).toEqual(answer);
      expect(peerWrites.addAlbumAssets).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes a member addition on', async () => {
      const write = { userId: USER, members: [{ ...member, role: 'viewer' }] };

      const { status } = await sendWrite('POST', members, write);

      expect(status).toBe(204);
      expect(peerWrites.addAlbumMembers).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes a member removal on', async () => {
      const write = { userId: USER, member };

      const { status } = await sendWrite('POST', removal, write);

      expect(status).toBe(204);
      expect(peerWrites.removeAlbumMember).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes a role change on', async () => {
      const write = { userId: USER, member, role: 'editor' };

      const { status } = await sendWrite('PATCH', members, write);

      expect(status).toBe(204);
      expect(peerWrites.updateAlbumMember).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it.each([
      ['no assets', 'POST', assets, { userId: USER, assets: [] }],
      ['too many assets', 'POST', assets, { userId: USER, assets: Array.from({ length: 1001 }, () => asset) }],
      ['a member without an instance', 'POST', removal, { userId: USER, member: { userId: USER } }],
      ['ownership', 'PATCH', members, { userId: USER, member, role: 'owner' }],
      ['no assets to add', 'POST', additions, { userId: USER, assets: [], lines: [] }],
      [
        'too many assets to add',
        'POST',
        additions,
        { userId: USER, assets: Array.from({ length: 251 }, () => asset), lines: [] },
      ],
      ['a malformed line', 'POST', additions, { userId: USER, assets: [asset], lines: [{ id: USER }] }],
      ['no members to add', 'POST', members, { userId: USER, members: [] }],
      [
        'too many members to add',
        'POST',
        members,
        { userId: USER, members: Array.from({ length: 101 }, () => ({ ...member, role: 'viewer' })) },
      ],
      ['an owner to add', 'POST', members, { userId: USER, members: [{ ...member, role: 'owner' }] }],
      [
        'a member to add without an instance',
        'POST',
        members,
        { userId: USER, members: [{ userId: USER, role: 'viewer' }] },
      ],
      [
        'a member to add whose ID is not a UUID',
        'POST',
        members,
        { userId: USER, members: [{ ...member, userId: 'bob', role: 'viewer' }] },
      ],
      [
        'a member to add whose instance is not an instance name',
        'POST',
        members,
        { userId: USER, members: [{ ...member, instance: 'not an instance', role: 'viewer' }] },
      ],
    ] as const)('refuses %s', async (_, method, path, body) => {
      const { status } = await sendWrite(method, path, body);

      expect(status).toBe(400);
      expect(peerWrites.addAlbumMembers).not.toHaveBeenCalled();
      expect(peerWrites.addAlbumAssets).not.toHaveBeenCalled();
      expect(peerWrites.removeAlbumAssets).not.toHaveBeenCalled();
      expect(peerWrites.removeAlbumMember).not.toHaveBeenCalled();
      expect(peerWrites.updateAlbumMember).not.toHaveBeenCalled();
    });
  });

  describe('album activities', () => {
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
    const USER = '6f0c3a52-2b1e-4d8e-9a77-0c5b1d2e3f40';
    const asset = { assetId: USER, assetInstance: 'c.example' };
    const base = `/federation/v1/albums/${ALBUM}/activities`;

    it('passes a search on and answers with the activities', async () => {
      const answer = { activities: [] };
      peerActivities.search.mockResolvedValue(answer);
      const write = { userId: USER, asset, type: 'comment' };

      const { status, body } = await sendWrite('POST', `${base}/search`, write);

      expect(status).toBe(200);
      expect(body).toEqual(answer);
      expect(peerActivities.search).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes a statistics request on and answers with the counts', async () => {
      peerActivities.statistics.mockResolvedValue({ comments: 1, likes: 2 });

      const { status, body } = await sendWrite('POST', `${base}/statistics`, { userId: USER });

      expect(status).toBe(200);
      expect(body).toEqual({ comments: 1, likes: 2 });
      expect(peerActivities.statistics).toHaveBeenCalledWith('b.example', ALBUM, { userId: USER });
    });

    it('passes a creation on and answers with the result', async () => {
      peerActivities.create.mockResolvedValue({ duplicate: true });
      const write = { userId: USER, type: 'like', asset };

      const { status, body } = await sendWrite('POST', base, write);

      expect(status).toBe(200);
      expect(body).toEqual({ duplicate: true });
      expect(peerActivities.create).toHaveBeenCalledWith('b.example', ALBUM, write);
    });

    it('passes a deletion on', async () => {
      const { status } = await sendWrite('POST', `${base}/${USER}/delete`, { userId: USER });

      expect(status).toBe(204);
      expect(peerActivities.delete).toHaveBeenCalledWith('b.example', ALBUM, USER, { userId: USER });
    });

    it.each([
      ['a comment without text', base, { userId: USER, type: 'comment' }],
      ['a like with text', base, { userId: USER, type: 'like', comment: 'hi' }],
      ['an unknown level', `${base}/search`, { userId: USER, level: 'sideways' }],
      ['an author without an instance', `${base}/search`, { userId: USER, author: { userId: USER } }],
      ['no user', `${base}/statistics`, {}],
    ])('refuses %s', async (_, path, body) => {
      const { status } = await sendWrite('POST', path, body);

      expect(status).toBe(400);
      expect(peerActivities.search).not.toHaveBeenCalled();
      expect(peerActivities.statistics).not.toHaveBeenCalled();
      expect(peerActivities.create).not.toHaveBeenCalled();
    });
  });

  describe('GET /federation/v1/assets/:id/:file', () => {
    const ASSET = '6f0c3a52-2b1e-4d8e-9a77-0c5b1d2e3f40';
    const ALBUM = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
    const path = `/federation/v1/assets/${ASSET}/thumbnail-1.webp`;
    const own = generateKeyPairSync('ed25519');
    const holderKey = generateKeyPairSync('ed25519');
    let dir: string;

    const get = async ({ grant = true } = {}) => {
      const req = request(ctx.getHttpServer())
        .get(path)
        .set(
          await signRequest(
            { method: 'GET', url: `https://a.example${path}` },
            { name: 'c.example', privateKey: holderKey.privateKey },
          ),
        );
      if (!grant) {
        return req;
      }
      const { token } = await signGrant(
        { issuer: 'a.example', audience: 'a.example', holder: 'c.example', album: ALBUM },
        own.privateKey,
      );
      return req.set('Fedimmich-Grant', token);
    };

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'federation-asset-'));
      return () => rm(dir, { recursive: true });
    });

    beforeEach(() => {
      instanceKeys.getOrCreate.mockResolvedValue(own);
      peerKeys.get.mockResolvedValue(holderKey.publicKey);
      assetFiles.getFileForGrant.mockReset();
    });

    it('sends the file the service finds for the grant', async () => {
      const file = join(dir, 'thumb.webp');
      await writeFile(file, 'bytes');
      assetFiles.getFileForGrant.mockResolvedValue(
        new ImmichFileResponse({ path: file, contentType: 'image/webp', cacheControl: CacheControl.None }),
      );

      const { status, headers, body } = await get();

      expect(status).toBe(200);
      expect(headers['content-type']).toBe('image/webp');
      expect(body.toString()).toBe('bytes');
      expect(assetFiles.getFileForGrant).toHaveBeenCalledWith(
        { holder: 'c.example', issuer: 'a.example', album: ALBUM },
        ASSET,
        'thumbnail-1.webp',
      );
    });

    it('answers no_file when the service refuses', async () => {
      assetFiles.getFileForGrant.mockRejectedValue(new NoFileException());

      const { status, body } = await get();

      expect(status).toBe(404);
      expect(body).toEqual({ message: expect.any(String), code: 'no_file' });
    });

    it('answers no_file when the file is not on disk', async () => {
      assetFiles.getFileForGrant.mockResolvedValue(
        new ImmichFileResponse({ path: join(dir, 'gone'), contentType: 'image/webp', cacheControl: CacheControl.None }),
      );

      const { status, body } = await get();

      expect(status).toBe(404);
      expect(body.code).toBe('no_file');
    });

    it('refuses a request without a grant before asking the service', async () => {
      const { status, body } = await get({ grant: false });

      expect(status).toBe(401);
      expect(body.code).toBe('bad_grant');
      expect(assetFiles.getFileForGrant).not.toHaveBeenCalled();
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
