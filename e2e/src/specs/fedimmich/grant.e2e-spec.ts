import { createPublicKey, verify } from 'node:crypto';
import { instances, Login, seed } from 'src/fedimmich/instances.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

const HOUR_MS = 60 * 60 * 1000;

const title = `Grant ${Date.now().toString(36)}`;

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('grants between instances', () => {
  let dan: Login;
  let adminB: Login;
  let adminC: Login;
  let shared: string;
  let unshared: string;

  const newAlbum = async (albumName: string) => {
    const { status, body } = await request(a.url).post('/api/albums').set(auth(dan)).send({ albumName });
    expect(status).toBe(201);
    return body.id as string;
  };

  const askForGrant = (from: typeof a, login: Login, album: string) =>
    request(from.url).get(`/api/admin/fedimmich/grant/${a.name}`).query({ album, audience: a.name }).set(auth(login));

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ admin: adminB } = await seed(b));
    ({ admin: adminC } = await seed(c));
    shared = await newAlbum(title);
    unshared = await newAlbum(`${title} unshared`);

    // The pull loops start in backoff while the stack boots.
    let bobOnA: string | undefined;
    await vi.waitFor(
      async () => {
        const { body } = await request(a.url).get(`/api/albums/${shared}/share-candidates`).set(auth(dan));
        bobOnA = (body as { id: string; name: string }[]).find(({ name }) => name === b.user.name)?.id;
        expect(bobOnA).toBeDefined();
      },
      { timeout: 120_000, interval: 500 },
    );
    await request(a.url)
      .put(`/api/albums/${shared}/users`)
      .set(auth(dan))
      .send({ albumUsers: [{ userId: bobOnA, role: 'viewer' }] })
      .expect(200);
  }, 130_000);

  it('A issues B a grant for an album Bob is a member of', async () => {
    const before = Date.now();
    const { status, body } = await askForGrant(b, adminB, shared);
    expect(status).toBe(200);

    const { body: document } = await request(a.url).get('/.well-known/fedimmich').expect(200);
    const publicKey = createPublicKey({ key: document.publicKey, format: 'jwk' });
    const [header, payload, signature] = (body.grant as string).split('.', 3);
    expect(verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(
      true,
    );

    expect(decode(header)).toEqual({ alg: 'EdDSA', typ: 'fedimmich-grant+jwt' });
    const claims = decode(payload);
    expect(claims).toMatchObject({ iss: a.name, aud: a.name, sub: b.name, album: shared });
    expect(claims.exp * 1000 - before).toBeGreaterThan(HOUR_MS - 5000);
    expect(claims.exp * 1000 - before).toBeLessThanOrEqual(HOUR_MS + 1000);
    expect(new Date(body.expiresAt).getTime()).toBe(claims.exp * 1000);
  });

  it('A refuses C, which has no member of the album', async () => {
    const { status, body } = await askForGrant(c, adminC, shared);
    expect(status).toBe(400);
    expect(body.message).toContain('no_grant');
  });

  it('A refuses B an album that is not shared with Bob', async () => {
    const { status, body } = await askForGrant(b, adminB, unshared);
    expect(status).toBe(400);
    expect(body.message).toContain('no_grant');
  });
});

describe('a grant presented to a third instance', () => {
  let adminC: Login;
  let album: string;

  const grantFor = async (audience: string) => {
    const { status, body } = await request(c.url)
      .get(`/api/admin/fedimmich/grant/${a.name}`)
      .query({ album, audience })
      .set(auth(adminC));
    expect(status).toBe(200);
    return body.grant as string;
  };

  const present = (grant: string) =>
    request(c.url).get(`/api/admin/fedimmich/hello-grant/${b.name}`).query({ grant }).set(auth(adminC));

  beforeAll(async () => {
    const { user: dan } = await seed(a);
    ({ admin: adminC } = await seed(c));
    await seed(b);
    const { body } = await request(a.url)
      .post('/api/albums')
      .set(auth(dan))
      .send({ albumName: `${title} for Carol` })
      .expect(201);
    album = body.id;

    let carolOnA: string | undefined;
    await vi.waitFor(
      async () => {
        const { body } = await request(a.url).get(`/api/albums/${album}/share-candidates`).set(auth(dan));
        carolOnA = (body as { id: string; name: string }[]).find(({ name }) => name === c.user.name)?.id;
        expect(carolOnA).toBeDefined();
      },
      { timeout: 120_000, interval: 500 },
    );
    await request(a.url)
      .put(`/api/albums/${album}/users`)
      .set(auth(dan))
      .send({ albumUsers: [{ userId: carolOnA, role: 'viewer' }] })
      .expect(200);
  }, 130_000);

  it('B honours the grant A issued to C, though B does not list C', async () => {
    const { status, body } = await present(await grantFor(b.name));
    expect(status).toBe(200);
    expect(body).toEqual({ name: b.name, holder: c.name, issuer: a.name, album });
  });

  it('B refuses a grant issued for A', async () => {
    const { status, body } = await present(await grantFor(a.name));
    expect(status).toBe(400);
    expect(body.message).toContain('bad_grant');
  });
});
