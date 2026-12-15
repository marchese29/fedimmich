import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string };
type Candidate = { id: string; name: string };

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const title = `Trip ${Date.now().toString(36)}`;
const renamed = `${title} renamed`;

describe('an album renamed from another instance', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let albumId: string;

  const findAlbum = async (instance: Instance, login: Login, albumName: string) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as Album[]).find((candidate) => candidate.albumName === albumName);
    expect(album, `${albumName} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const rename = (instance: Instance, login: Login, id: string, albumName: string) =>
    request(instance.url).patch(`/api/albums/${id}`).set(auth(login)).send({ albumName });

  const waitForAlbum = (instance: Instance, login: Login, albumName: string) =>
    vi.waitFor(() => findAlbum(instance, login, albumName), { timeout: 60_000, interval: 500 });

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

    await waitForAlbum(b, bob, title);
    await waitForAlbum(c, carol, title);
  }, 250_000);

  it('shows the name Bob gives it on B to Dan on A and Carol on C', async () => {
    const { id } = await findAlbum(b, bob, title);

    await rename(b, bob, id, renamed).expect(200);

    await expect(findAlbum(a, dan, renamed)).resolves.toMatchObject({ id: albumId });
    await findAlbum(b, bob, renamed);
    await waitForAlbum(c, carol, renamed);
  }, 70_000);

  it("refuses Carol's rename, since she is a viewer", async () => {
    const { id } = await findAlbum(c, carol, renamed);

    await rename(c, carol, id, `${title} by Carol`).expect(400);

    await findAlbum(a, dan, renamed);
  });
});
