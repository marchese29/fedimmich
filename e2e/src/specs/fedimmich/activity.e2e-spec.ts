import { Instance, instances, Login, seed } from 'src/fedimmich/instances.js';
import { makeRandomImage } from 'src/generators.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string };
type Candidate = { id: string; name: string };
type Activity = { id: string; type: string; comment?: string | null; user: { name: string } };

const summary = (activity: Activity) => ({
  type: activity.type,
  comment: activity.comment ?? null,
  name: activity.user.name,
});

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const title = `Chat ${Date.now().toString(36)}`;

const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 500 });

describe('comments and likes on an album of another instance', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let albumId: string;
  let photoId: string;
  let commentId: string;
  const onB = {} as { album: string; photo: string };
  const onC = {} as { album: string; photo: string };

  const findAlbum = async (instance: Instance, login: Login) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as Album[]).find(({ albumName }) => albumName === title);
    expect(album, `${title} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const albumPhoto = async (instance: Instance, login: Login, id: string) => {
    const { status, body } = await request(instance.url)
      .post('/api/search/metadata')
      .set(auth(login))
      .send({ albumIds: [id] });
    expect(status).toBe(200);
    const ids = (body.assets.items as { id: string }[]).map((asset) => asset.id);
    expect(ids).toHaveLength(1);
    return ids[0];
  };

  const list = async (instance: Instance, login: Login, album: string, photo: string) => {
    const { status, body } = await request(instance.url)
      .get('/api/activities')
      .query({ albumId: album, assetId: photo })
      .set(auth(login));
    expect(status).toBe(200);
    return body as Activity[];
  };

  const activityIds = async (instance: Instance, login: Login, album: string, photo: string) => {
    const found = await list(instance, login, album, photo);
    return found.map(({ id }) => id);
  };

  const counts = async (instance: Instance, login: Login, album: string, photo: string) => {
    const { status, body } = await request(instance.url)
      .get('/api/activities/statistics')
      .query({ albumId: album, assetId: photo })
      .set(auth(login));
    expect(status).toBe(200);
    return body as { comments: number; likes: number };
  };

  beforeAll(async () => {
    ({ user: dan } = await seed(a));
    ({ user: bob } = await seed(b));
    ({ user: carol } = await seed(c));
  });

  it('shares an album with one photo with Bob and Carol', async () => {
    const now = new Date().toISOString();
    const upload = await request(a.url)
      .post('/api/assets')
      .set(auth(dan))
      .attach('assetData', makeRandomImage(), 'photo.png')
      .field('fileCreatedAt', now)
      .field('fileModifiedAt', now);
    expect([200, 201]).toContain(upload.status);
    photoId = upload.body.id;

    const created = await request(a.url)
      .post('/api/albums')
      .set(auth(dan))
      .send({ albumName: title, assetIds: [photoId] });
    expect(created.status).toBe(201);
    albumId = created.body.id;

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

    for (const [instance, login, copy] of [
      [b, bob, onB],
      [c, carol, onC],
    ] as const) {
      const { id } = await eventually(() => findAlbum(instance, login));
      copy.album = id;
      copy.photo = await eventually(() => albumPhoto(instance, login, copy.album));
    }
  }, 250_000);

  it('lets Bob comment on the photo and like it on B', async () => {
    const comment = await request(b.url)
      .post('/api/activities')
      .set(auth(bob))
      .send({ albumId: onB.album, assetId: onB.photo, type: 'comment', comment: 'Lovely' });
    expect(comment.status).toBe(201);
    commentId = comment.body.id;

    await request(b.url)
      .post('/api/activities')
      .set(auth(bob))
      .send({ albumId: onB.album, assetId: onB.photo, type: 'like' })
      .expect(201);
  });

  it("shows Bob's comment and like to Dan on A and Carol on C, with the counts", async () => {
    const seen = [
      [a, dan, albumId, photoId],
      [c, carol, onC.album, onC.photo],
    ] as const;
    for (const [instance, login, album, photo] of seen) {
      const found = await list(instance, login, album, photo);

      expect(found.map((activity) => summary(activity))).toEqual(
        expect.arrayContaining([
          { type: 'comment', comment: 'Lovely', name: b.user.name },
          { type: 'like', comment: null, name: b.user.name },
        ]),
      );
      expect(found).toHaveLength(2);
      await expect(counts(instance, login, album, photo)).resolves.toEqual({ comments: 1, likes: 1 });
    }
  });

  it("refuses Bob's delete of a comment Dan made", async () => {
    const made = await request(a.url)
      .post('/api/activities')
      .set(auth(dan))
      .send({ albumId, assetId: photoId, type: 'comment', comment: 'Thanks' });
    expect(made.status).toBe(201);
    const onBob = await list(b, bob, onB.album, onB.photo);
    const dans = onBob.find(({ comment }) => comment === 'Thanks')!;

    await request(b.url).delete(`/api/activities/${dans.id}`).set(auth(bob)).expect(400);

    const onA = await list(a, dan, albumId, photoId);
    expect(onA.map(({ id }) => id)).toContain(dans.id);
  });

  it('removes the comment on A and C when Bob deletes it on B', async () => {
    await request(b.url).delete(`/api/activities/${commentId}`).set(auth(bob)).expect(204);

    await expect(activityIds(a, dan, albumId, photoId)).resolves.not.toContain(commentId);
    await expect(activityIds(b, bob, onB.album, onB.photo)).resolves.not.toContain(commentId);
    await expect(activityIds(c, carol, onC.album, onC.photo)).resolves.not.toContain(commentId);
  });
});
