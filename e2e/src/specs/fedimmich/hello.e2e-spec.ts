import { instances, Login, seed } from 'src/fedimmich/instances.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const { a, b, c } = instances;

describe('hello between instances', () => {
  let adminA: Login;
  let adminB: Login;
  let dan: Login;

  beforeAll(async () => {
    ({ admin: adminA, user: dan } = await seed(a));
    ({ admin: adminB } = await seed(b));
  });

  const hello = (from: typeof a, to: typeof a, login: Login) =>
    request(from.url).get(`/api/admin/fedimmich/hello/${to.name}`).set('Authorization', `Bearer ${login.accessToken}`);

  it('A calls B', async () => {
    const { status, body } = await hello(a, b, adminA);
    expect(status).toBe(200);
    expect(body).toEqual({ name: b.name, peer: a.name });
  });

  it('B calls A', async () => {
    const { status, body } = await hello(b, a, adminB);
    expect(status).toBe(200);
    expect(body).toEqual({ name: a.name, peer: b.name });
  });

  it('B refuses to call C, which it does not trust', async () => {
    const { status, body } = await hello(b, c, adminB);
    expect(status).toBe(400);
    expect(body.message).toContain('not on the trusted-instance list');
  });

  it('each instance has its own key', async () => {
    const documents = await Promise.all(
      [a, b, c].map(async (instance) => {
        const { status, body } = await request(instance.url).get('/.well-known/fedimmich');
        expect(status).toBe(200);
        expect(body.name).toBe(instance.name);
        return body;
      }),
    );
    expect(new Set(documents.map((document) => document.publicKey.x)).size).toBe(3);
  });

  it('refuses an unsigned federation request', async () => {
    const { status, body } = await request(b.url).get('/api/federation/v1/hello');
    expect(status).toBe(401);
    expect(body.code).toBe('bad_signature');
  });

  it('refuses the trigger to a user who is not an admin', async () => {
    const { status } = await hello(a, b, dan);
    expect(status).toBe(403);
  });
});
