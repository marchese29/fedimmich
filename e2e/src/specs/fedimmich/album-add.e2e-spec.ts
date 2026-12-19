import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string };
type Candidate = { id: string; name: string };
type Asset = { id: string; owner: { name: string } };

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const title = `Contributions ${Date.now().toString(36)}`;

const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 500 });

describe('a photo added to an album from another instance', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let albumId: string;
  let onB: Album;
  let onC: Album;
  let photo: string;

  const findAlbum = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as Album[]).find((candidate) => candidate.albumName === title);
    expect(album, `${title} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const waitForAlbum = (instance: Instance, login: Login) =>
    vi.waitFor(() => findAlbum(instance, login), { timeout: 60_000, interval: 500 });

  const albumAssets = async (instance: Instance, login: Login, id: string) => {
    const { status, body } = await request(instance.url)
      .post('/api/search/metadata')
      .set(auth(login))
      .send({ albumIds: [id] });
    expect(status).toBe(200);
    return (body.assets.items as { id: string }[]).map(({ id }) => id);
  };

  const upload = async (instance: Instance, login: Login) => {
    const now = new Date().toISOString();
    const { status, body } = await request(instance.url)
      .post('/api/assets')
      .set(auth(login))
      .attach('assetData', makeRandomImage(), 'photo.png')
      .field('fileCreatedAt', now)
      .field('fileModifiedAt', now);
    expect([200, 201]).toContain(status);
    return body.id as string;
  };

  const ownerOf = async (instance: Instance, login: Login, id: string) => {
    const { status, body } = await request(instance.url).get(`/api/assets/${id}`).set(auth(login));
    expect(status).toBe(200);
    return (body as Asset).owner.name;
  };

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ user: bob } = await seed(b));
    ({ user: carol } = await seed(c));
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

    onB = await waitForAlbum(b, bob);
    onC = await waitForAlbum(c, carol);
  }, 250_000);

  it("lists Bob's photo on A, B and C when he adds it on B", async () => {
    photo = await upload(b, bob);

    const { status, body } = await request(b.url)
      .put(`/api/albums/${onB.id}/assets`)
      .set(auth(bob))
      .send({ ids: [photo] });

    expect(status).toBe(200);
    expect(body).toEqual([{ id: photo, success: true }]);
    const onA = await albumAssets(a, dan, albumId);
    expect(onA).toHaveLength(1);
    await expect(ownerOf(a, dan, onA[0])).resolves.toBe(b.user.name);
    await expect(albumAssets(b, bob, onB.id)).resolves.toEqual([photo]);
    await eventually(async () => expect(await albumAssets(c, carol, onC.id)).toHaveLength(1));
  }, 100_000);

  it('adds a second photo to the album and to an album of Bob on B at once', async () => {
    const second = await upload(b, bob);
    const { status, body } = await request(b.url)
      .post('/api/albums')
      .set(auth(bob))
      .send({ albumName: `${title} mine` });
    expect(status).toBe(201);
    const mine = body.id as string;

    await request(b.url)
      .put('/api/albums/assets')
      .set(auth(bob))
      .send({ albumIds: [onB.id, mine], assetIds: [second] })
      .expect(200);

    await expect(albumAssets(b, bob, onB.id)).resolves.toEqual(expect.arrayContaining([photo, second]));
    await expect(albumAssets(b, bob, mine)).resolves.toEqual([second]);
    await expect(albumAssets(a, dan, albumId)).resolves.toHaveLength(2);
    await eventually(async () => expect(await albumAssets(c, carol, onC.id)).toHaveLength(2));
  }, 100_000);

  it("refuses Carol's add, since she is a viewer", async () => {
    const own = await upload(c, carol);

    await request(c.url)
      .put(`/api/albums/${onC.id}/assets`)
      .set(auth(carol))
      .send({ ids: [own] })
      .expect(400);

    await expect(albumAssets(a, dan, albumId)).resolves.toHaveLength(2);
  });
});
