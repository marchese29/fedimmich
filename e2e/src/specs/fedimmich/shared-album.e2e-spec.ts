import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type AlbumUser = { role: string; user: { id: string; name: string } };
type Album = { id: string; albumName: string; assetCount: number; albumUsers: AlbumUser[] };
type Candidate = { id: string; name: string };

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const title = `Holiday ${Date.now().toString(36)}`;
const renamed = `${title} renamed`;

const byName = (left: string, right: string) => left.localeCompare(right);

describe('an album shared across three instances', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let albumId: string;

  const listAlbums = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    return body as Album[];
  };

  const findAlbum = async (instance: Instance, login: Login, albumName: string) => {
    const albums = await listAlbums(instance, login);
    const album = albums.find((candidate) => candidate.albumName === albumName);
    expect(album, `${albumName} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const shareCandidates = async (instance: Instance, login: Login, id: string) => {
    const { status, body } = await request(instance.url).get(`/api/albums/${id}/share-candidates`).set(auth(login));
    expect(status).toBe(200);
    return body as Candidate[];
  };

  const candidateNames = async (instance: Instance, login: Login, id: string) => {
    const candidates = await shareCandidates(instance, login, id);
    return candidates.map(({ name }) => name);
  };

  const notificationTypes = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/notifications').set(auth(login));
    expect(status).toBe(200);
    return (body as { type: string }[]).map(({ type }) => type);
  };

  const upload = async () => {
    const now = new Date().toISOString();
    const { status, body } = await request(a.url)
      .post('/api/assets')
      .set(auth(dan))
      .attach('assetData', makeRandomImage(), 'photo.png')
      .field('fileCreatedAt', now)
      .field('fileModifiedAt', now);
    // 200 is a duplicate of an earlier run's upload: generated images repeat per process.
    expect([200, 201]).toContain(status);
    return body.id as string;
  };

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ user: bob } = await seed(b));
    ({ user: carol } = await seed(c));
  });

  it('lists Bob and Carol as share candidates on A once the pull loops are up', async () => {
    const { status, body } = await request(a.url).post('/api/albums').set(auth(dan)).send({ albumName: title });
    expect(status).toBe(201);
    albumId = body.id;

    // The loops start in backoff while the stack boots.
    await vi.waitFor(
      async () => {
        expect(await candidateNames(a, dan, albumId)).toEqual(expect.arrayContaining([b.user.name, c.user.name]));
      },
      { timeout: 120_000, interval: 500 },
    );
  }, 130_000);

  it('shows Bob and Carol the album with its members and asset', async () => {
    const candidates = await shareCandidates(a, dan, albumId);
    const assetId = await upload();

    await request(a.url)
      .put(`/api/albums/${albumId}/assets`)
      .set(auth(dan))
      .send({ ids: [assetId] })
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

    const members = [a.user.name, b.user.name, c.user.name].toSorted(byName);
    for (const [instance, login] of [
      [b, bob],
      [c, carol],
    ] as const) {
      await vi.waitFor(
        async () => {
          const album = await findAlbum(instance, login, title);
          expect(album.assetCount).toBe(1);
          expect(album.albumUsers.map(({ user }) => user.name).toSorted(byName)).toEqual(members);
        },
        { timeout: 60_000, interval: 500 },
      );
    }
  }, 150_000);

  it('invites Bob on B, and raises no update for what arrived with the invite', async () => {
    await vi.waitFor(
      async () => {
        const types = await notificationTypes(b, bob);
        expect(types).toContain('AlbumInvite');
        expect(types).not.toContain('AlbumUpdate');
      },
      { timeout: 60_000, interval: 500 },
    );
  }, 70_000);

  it('does not offer Carol to Bob on B, since she is not a direct peer there', async () => {
    // Bob is a viewer of Dan's album, so he asks on an album of his own; candidates are the same for any album.
    const { status, body } = await request(b.url)
      .post('/api/albums')
      .set(auth(bob))
      .send({ albumName: `${title} B` });
    expect(status).toBe(201);

    const names = await candidateNames(b, bob, body.id);

    expect(names).toContain(a.user.name);
    expect(names).not.toContain(c.user.name);
  });

  it('carries a rename, a second asset and a removed member', async () => {
    const candidates = await shareCandidates(a, dan, albumId);
    const carolOnA = candidates.find(({ name }) => name === c.user.name)!;
    const assetId = await upload();

    await request(a.url).patch(`/api/albums/${albumId}`).set(auth(dan)).send({ albumName: renamed }).expect(200);
    await request(a.url)
      .put(`/api/albums/${albumId}/assets`)
      .set(auth(dan))
      .send({ ids: [assetId] })
      .expect(200);
    await request(a.url).delete(`/api/albums/${albumId}/user/${carolOnA.id}`).set(auth(dan)).expect(204);

    await vi.waitFor(
      async () => {
        const album = await findAlbum(b, bob, renamed);
        expect(album.assetCount).toBe(2);
        expect(album.albumUsers.map(({ user }) => user.name)).not.toContain(c.user.name);
      },
      { timeout: 60_000, interval: 500 },
    );

    await vi.waitFor(
      async () => {
        const albums = await listAlbums(c, carol);
        const names = albums.map(({ albumName }) => albumName);
        expect(names).not.toContain(title);
        expect(names).not.toContain(renamed);
      },
      { timeout: 60_000, interval: 500 },
    );
  }, 150_000);

  // Immich queues an album update with a five minute delay.
  it('tells Bob on B about the second asset', async () => {
    await vi.waitFor(
      async () => {
        expect(await notificationTypes(b, bob)).toContain('AlbumUpdate');
      },
      { timeout: 420_000, interval: 5000 },
    );
  }, 430_000);
});
