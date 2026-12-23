import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string };
type Detail = Album & { albumUsers: { role: string; user: { id: string; name: string } }[] };
type Candidate = { id: string; name: string };

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const title = `Trip ${Date.now().toString(36)}`;
const renamed = `${title} renamed`;

const detail = async (instance: Instance, login: Login, id: string) => {
  const { status, body } = await request(instance.url).get(`/api/albums/${id}`).set(auth(login));
  expect(status).toBe(200);
  return body as Detail;
};

const albumAssetIds = async (instance: Instance, login: Login, albumId: string) => {
  const { status, body } = await request(instance.url)
    .post('/api/search/metadata')
    .set(auth(login))
    .send({ albumIds: [albumId] });
  expect(status).toBe(200);
  return (body.assets.items as { id: string }[]).map(({ id }) => id);
};

const roleOf = async (instance: Instance, login: Login, id: string, name: string) => {
  const { albumUsers } = await detail(instance, login, id);
  return albumUsers.find(({ user }) => user.name === name)?.role;
};

const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 500 });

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

  describe('removals and role changes', () => {
    it('removes a photo from A and C when Bob removes it on B', async () => {
      const now = new Date().toISOString();
      const upload = await request(a.url)
        .post('/api/assets')
        .set(auth(dan))
        .attach('assetData', makeRandomImage(), 'photo.png')
        .field('fileCreatedAt', now)
        .field('fileModifiedAt', now);
      expect([200, 201]).toContain(upload.status);
      await request(a.url)
        .put(`/api/albums/${albumId}/assets`)
        .set(auth(dan))
        .send({ ids: [upload.body.id] })
        .expect(200);
      const onB = await findAlbum(b, bob, renamed);
      const onC = await findAlbum(c, carol, renamed);
      const photoOnB = await eventually(async () => {
        const ids = await albumAssetIds(b, bob, onB.id);
        expect(ids).toHaveLength(1);
        return ids[0];
      });
      await eventually(async () => expect(await albumAssetIds(c, carol, onC.id)).toHaveLength(1));

      await request(b.url)
        .delete(`/api/albums/${onB.id}/assets`)
        .set(auth(bob))
        .send({ ids: [photoOnB] })
        .expect(200);

      await expect(albumAssetIds(a, dan, albumId)).resolves.toEqual([]);
      await expect(albumAssetIds(b, bob, onB.id)).resolves.toEqual([]);
      await eventually(async () => expect(await albumAssetIds(c, carol, onC.id)).toEqual([]));
    }, 130_000);

    it("shows Carol's new role on A and C when Bob makes her an editor on B", async () => {
      const onB = await findAlbum(b, bob, renamed);
      const onC = await findAlbum(c, carol, renamed);
      const { albumUsers } = await detail(b, bob, onB.id);
      const carolOnB = albumUsers.find(({ user }) => user.name === c.user.name)!;

      await request(b.url)
        .put(`/api/albums/${onB.id}/user/${carolOnB.user.id}`)
        .set(auth(bob))
        .send({ role: 'editor' })
        .expect(204);

      expect(await roleOf(a, dan, albumId, c.user.name)).toBe('editor');
      await eventually(async () => expect(await roleOf(c, carol, onC.id, c.user.name)).toBe('editor'));
    }, 70_000);

    it('takes Bob out of the album on A and C when he leaves on B', async () => {
      const onB = await findAlbum(b, bob, renamed);
      const onC = await findAlbum(c, carol, renamed);

      await request(b.url).delete(`/api/albums/${onB.id}/user/${bob.userId}`).set(auth(bob)).expect(204);

      const { body } = await request(b.url).get('/api/albums').set(auth(bob));
      expect((body as Album[]).map(({ id }) => id)).not.toContain(onB.id);
      expect(await roleOf(a, dan, albumId, b.user.name)).toBeUndefined();
      await eventually(async () => expect(await roleOf(c, carol, onC.id, b.user.name)).toBeUndefined());
    }, 70_000);
  });
});
