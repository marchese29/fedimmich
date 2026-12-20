import { createHash } from 'node:crypto';
import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Candidate = { id: string; name: string };

const title = `Contribution ${Date.now().toString(36)}`;

const sha1 = (bytes: Buffer) => createHash('sha1').update(bytes).digest('hex');

const binary = (req: request.Test) =>
  req.buffer(true).parse((res, callback) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });

const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 500 });

describe('a contributed photo, served, locked and deleted', () => {
  let dan: Login;
  let bob: Login;
  let bobAdmin: Login;
  let carol: Login;
  let albumId: string;
  let onB: string;
  let onC: string;
  let upload: Buffer;
  let first: string;
  let firstOnA: string;
  let firstOnC: string;

  const albumIdOn = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as { id: string; albumName: string }[]).find(({ albumName }) => albumName === title);
    expect(album, `${title} on ${instance.name}`).toBeDefined();
    return album!.id;
  };

  const albumAssets = async (instance: Instance, login: Login, id: string) => {
    const { status, body } = await request(instance.url)
      .post('/api/search/metadata')
      .set(auth(login))
      .send({ albumIds: [id] });
    expect(status).toBe(200);
    return (body.assets.items as { id: string }[]).map(({ id }) => id);
  };

  const uploadImage = async (bytes: Buffer) => {
    const now = new Date().toISOString();
    const { status, body } = await request(b.url)
      .post('/api/assets')
      .set(auth(bob))
      .attach('assetData', bytes, 'contribution.png')
      .field('fileCreatedAt', now)
      .field('fileModifiedAt', now);
    expect([200, 201]).toContain(status);
    return body.id as string;
  };

  const addToAlbum = (id: string) =>
    request(b.url)
      .put(`/api/albums/${onB}/assets`)
      .set(auth(bob))
      .send({ ids: [id] })
      .expect(200);

  const pauseThumbnails = (isPaused: boolean) =>
    request(b.url).put('/api/queues/thumbnailGeneration').set(auth(bobAdmin)).send({ isPaused }).expect(200);

  /** The IDs of the album's photos on `instance`, once there are `count`. */
  const photoOn = async (instance: Instance, login: Login, id: string, count: number) => {
    let ids: string[] = [];
    await eventually(async () => {
      ids = await albumAssets(instance, login, id);
      expect(ids).toHaveLength(count);
    });
    return ids;
  };

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ user: bob, admin: bobAdmin } = await seed(b));
    ({ user: carol } = await seed(c));
  });

  afterAll(async () => {
    await pauseThumbnails(false);
  });

  it('shares an album with Bob as editor and Carol as viewer', async () => {
    const { status, body } = await request(a.url).post('/api/albums').set(auth(dan)).send({ albumName: title });
    expect(status).toBe(201);
    albumId = body.id;

    // The loops start in backoff while the stack boots.
    const candidates = await vi.waitFor(
      async () => {
        const response = await request(a.url).get(`/api/albums/${albumId}/share-candidates`).set(auth(dan));
        const found = response.body as Candidate[];
        expect(found.map(({ name }) => name)).toEqual(expect.arrayContaining([b.user.name, c.user.name]));
        return found;
      },
      { timeout: 120_000, interval: 500 },
    );
    const idOf = (user: string) => candidates.find(({ name }) => name === user)!.id;

    await request(a.url)
      .put(`/api/albums/${albumId}/users`)
      .set(auth(dan))
      .send({
        albumUsers: [
          { userId: idOf(b.user.name), role: 'editor' },
          { userId: idOf(c.user.name), role: 'viewer' },
        ],
      })
      .expect(200);

    onB = await vi.waitFor(() => albumIdOn(b, bob), { timeout: 60_000, interval: 500 });
    onC = await vi.waitFor(() => albumIdOn(c, carol), { timeout: 60_000, interval: 500 });
  }, 250_000);

  it('lists a photo Bob adds on A while B has no thumbnail for it', async () => {
    await pauseThumbnails(true);
    upload = makeRandomImage();
    first = await uploadImage(upload);
    await addToAlbum(first);

    await photoOn(a, dan, albumId, 1);
  }, 100_000);

  it('serves the thumbnail on A and C once the queue resumes', async () => {
    await pauseThumbnails(false);

    for (const [instance, login, id] of [
      [a, dan, albumId],
      [c, carol, onC],
    ] as const) {
      const [asset] = await photoOn(instance, login, id, 1);
      if (instance === a) {
        firstOnA = asset;
      } else {
        firstOnC = asset;
      }
      await vi.waitFor(
        async () => {
          const { status, headers, body } = await binary(
            request(instance.url).get(`/api/assets/${asset}/thumbnail`).set(auth(login)),
          );
          expect(status).toBe(200);
          expect(headers['content-type']).toMatch(/^image\//);
          expect((body as Buffer).length).toBeGreaterThan(0);
        },
        { timeout: 60_000, interval: 1000 },
      );
    }
  }, 150_000);

  it('serves the original on C, matching the upload', async () => {
    const [asset] = await photoOn(c, carol, onC, 1);

    const { status, body } = await binary(request(c.url).get(`/api/assets/${asset}/original`).set(auth(carol)));

    expect(status).toBe(200);
    expect(sha1(body as Buffer)).toBe(sha1(upload));
  });

  it('removes a photo Bob locks from A and C', async () => {
    const second = await uploadImage(makeRandomImage());
    await addToAlbum(second);
    await photoOn(a, dan, albumId, 2);
    await photoOn(c, carol, onC, 2);

    await request(b.url)
      .put('/api/assets')
      .set(auth(bob))
      .send({ ids: [second], visibility: 'locked' })
      .expect(204);

    expect(await photoOn(a, dan, albumId, 1)).toEqual([firstOnA]);
    expect(await photoOn(c, carol, onC, 1)).toEqual([firstOnC]);
  }, 150_000);

  it('removes a photo Bob deletes from A and C', async () => {
    await request(b.url)
      .delete('/api/assets')
      .set(auth(bob))
      .send({ ids: [first], force: true })
      .expect(204);

    await photoOn(a, dan, albumId, 0);
    await photoOn(c, carol, onC, 0);
  }, 100_000);

  it("removes Bob's photos from A and C when Dan removes Bob", async () => {
    await addToAlbum(await uploadImage(makeRandomImage()));
    await photoOn(a, dan, albumId, 1);
    await photoOn(c, carol, onC, 1);
    const { body } = await request(a.url).get(`/api/albums/${albumId}`).set(auth(dan)).expect(200);
    const bobOnA = (body.albumUsers as { user: { id: string; name: string } }[]).find(
      ({ user }) => user.name === b.user.name,
    )!.user.id;

    await request(a.url).delete(`/api/albums/${albumId}/user/${bobOnA}`).set(auth(dan)).expect(204);

    await photoOn(a, dan, albumId, 0);
    await photoOn(c, carol, onC, 0);
  }, 150_000);
});
