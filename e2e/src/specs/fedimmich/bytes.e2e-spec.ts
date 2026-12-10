import { createHash } from 'node:crypto';
import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string; albumUsers: { user: { id: string; name: string } }[] };
type Candidate = { id: string; name: string };

const title = `Bytes ${Date.now().toString(36)}`;

const sha1 = (bytes: Buffer) => createHash('sha1').update(bytes).digest('hex');

const binary = (req: request.Test) =>
  req.buffer(true).parse((res, callback) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });

describe('bytes across three instances', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let upload: Buffer;
  const members = new Map<Instance, { login: Login; assetId: string }>();

  const findAlbum = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as Album[]).find(({ albumName }) => albumName === title);
    expect(album, `${title} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const albumAssetIds = async (instance: Instance, login: Login, albumId: string) => {
    const { status, body } = await request(instance.url)
      .post('/api/search/metadata')
      .set(auth(login))
      .send({ albumIds: [albumId] });
    expect(status).toBe(200);
    return (body.assets.items as { id: string }[]).map(({ id }) => id);
  };

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ user: bob } = await seed(b));
    ({ user: carol } = await seed(c));
  });

  it('shares an album holding a fresh upload with Bob and Carol', async () => {
    const { status, body } = await request(a.url).post('/api/albums').set(auth(dan)).send({ albumName: title });
    expect(status).toBe(201);
    const albumId = body.id as string;

    // The loops start in backoff while the stack boots.
    let candidates: Candidate[] = [];
    await vi.waitFor(
      async () => {
        const response = await request(a.url).get(`/api/albums/${albumId}/share-candidates`).set(auth(dan));
        candidates = response.body as Candidate[];
        expect(candidates.map(({ name }) => name)).toEqual(expect.arrayContaining([b.user.name, c.user.name]));
      },
      { timeout: 120_000, interval: 500 },
    );

    upload = makeRandomImage();
    const now = new Date().toISOString();
    const uploaded = await request(a.url)
      .post('/api/assets')
      .set(auth(dan))
      .attach('assetData', upload, 'bytes.png')
      .field('fileCreatedAt', now)
      .field('fileModifiedAt', now);
    expect([200, 201]).toContain(uploaded.status);

    await request(a.url)
      .put(`/api/albums/${albumId}/assets`)
      .set(auth(dan))
      .send({ ids: [uploaded.body.id] })
      .expect(200);
    await request(a.url)
      .put(`/api/albums/${albumId}/users`)
      .set(auth(dan))
      .send({
        albumUsers: [b.user.name, c.user.name].map((name) => ({
          userId: candidates.find((candidate) => candidate.name === name)!.id,
          role: 'viewer',
        })),
      })
      .expect(200);

    for (const [instance, login] of [
      [b, bob],
      [c, carol],
    ] as const) {
      await vi.waitFor(
        async () => {
          const album = await findAlbum(instance, login);
          const ids = await albumAssetIds(instance, login, album.id);
          expect(ids).toHaveLength(1);
          members.set(instance, { login, assetId: ids[0] });
        },
        { timeout: 60_000, interval: 500 },
      );
    }
  }, 250_000);

  it.each([b, c])(
    'serves the thumbnail on $name',
    async (instance) => {
      const { login, assetId } = members.get(instance)!;

      // The thumbnail row arrives once A has generated it.
      await vi.waitFor(
        async () => {
          const { status, headers, body } = await binary(
            request(instance.url).get(`/api/assets/${assetId}/thumbnail`).set(auth(login)),
          );
          expect(status).toBe(200);
          expect(headers['content-type']).toMatch(/^image\//);
          expect((body as Buffer).length).toBeGreaterThan(0);
        },
        { timeout: 60_000, interval: 1000 },
      );
    },
    70_000,
  );

  it.each([b, c])('serves the original on $name, whole and in part', async (instance) => {
    const { login, assetId } = members.get(instance)!;
    const url = `/api/assets/${assetId}/original`;

    const whole = await binary(request(instance.url).get(url).set(auth(login)));
    expect(whole.status).toBe(200);
    expect(sha1(whole.body as Buffer)).toBe(sha1(upload));

    const part = await binary(request(instance.url).get(url).set(auth(login)).set('Range', 'bytes=0-99'));
    expect(part.status).toBe(206);
    expect((part.body as Buffer).equals(upload.subarray(0, 100))).toBe(true);
  });

  it("shows Bob's new avatar on A, and none on C where he is indirect", async () => {
    await request(b.url)
      .post('/api/users/profile-image')
      .set(auth(bob))
      .attach('file', makeRandomImage(), 'avatar.png')
      .expect(201);
    const own = await binary(request(b.url).get(`/api/users/${bob.userId}/profile-image`).set(auth(bob)));
    expect(own.status).toBe(200);

    const memberId = (album: Album) => album.albumUsers.find(({ user }) => user.name === b.user.name)!.user.id;
    const bobOnA = memberId(await findAlbum(a, dan));

    await vi.waitFor(
      async () => {
        const { status, body } = await binary(request(a.url).get(`/api/users/${bobOnA}/profile-image`).set(auth(dan)));
        expect(status).toBe(200);
        expect((body as Buffer).equals(own.body as Buffer)).toBe(true);
      },
      { timeout: 60_000, interval: 1000 },
    );

    const bobOnC = memberId(await findAlbum(c, carol));
    const { status } = await request(c.url).get(`/api/users/${bobOnC}/profile-image`).set(auth(carol));
    expect(status).toBe(404);
  }, 70_000);
});
