import { Instance, instances, Login, seed, seedUser } from 'src/fedimmich/instances.js';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { a, b, c } = instances;

const auth = ({ accessToken }: Login) => ({ Authorization: `Bearer ${accessToken}` });

type Album = { id: string; albumName: string };
type Detail = Album & { albumUsers: { role: string; user: { id: string; name: string } }[] };
type Candidate = { id: string; name: string };

const beth = { name: 'Beth', email: 'beth@b.example' };
const erin = { name: 'Erin', email: 'erin@a.example' };

// Unique per run, so a run against a stack left up by an earlier one does not find its albums.
const run = Date.now().toString(36);
const trip = `Trip ${run}`;
const other = `Other ${run}`;
const team = `Team ${run}`;

const refusal = 'Cannot share with a user of a server that is not trusted';

const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 500 });

const detail = async (instance: Instance, login: Login, id: string) => {
  const { status, body } = await request(instance.url).get(`/api/albums/${id}`).set(auth(login));
  expect(status).toBe(200);
  return body as Detail;
};

const roleOf = async (instance: Instance, login: Login, id: string, name: string) => {
  const { albumUsers } = await detail(instance, login, id);
  return albumUsers.find(({ user }) => user.name === name)?.role;
};

const memberNames = async (instance: Instance, login: Login, id: string) => {
  const { albumUsers } = await detail(instance, login, id);
  return albumUsers.map(({ user }) => user.name).toSorted((x, y) => x.localeCompare(y));
};

describe('inviting a user to an album of another instance', () => {
  let dan: Login;
  let bob: Login;
  let carol: Login;
  let bethOnB: Login;
  let erinOnA: Login;
  let tripOnA: string;
  let otherOnA: string;
  let tripName = trip;

  const findAlbum = async (instance: Instance, login: Login, albumName: string) => {
    const { status, body } = await request(instance.url).get('/api/albums').set(auth(login));
    expect(status).toBe(200);
    const album = (body as Album[]).find((candidate) => candidate.albumName === albumName);
    expect(album, `${albumName} on ${instance.name}`).toBeDefined();
    return album!;
  };

  const waitForAlbum = (instance: Instance, login: Login, albumName: string) =>
    vi.waitFor(() => findAlbum(instance, login, albumName), { timeout: 60_000, interval: 500 });

  const createAlbum = async (albumName: string) => {
    const { status, body } = await request(a.url).post('/api/albums').set(auth(dan)).send({ albumName });
    expect(status).toBe(201);
    return body.id as string;
  };

  const rename = async (albumName: string) => {
    await request(a.url).patch(`/api/albums/${tripOnA}`).set(auth(dan)).send({ albumName }).expect(200);
    tripName = albumName;
    await waitForAlbum(b, bob, albumName);
  };

  // Immich stores and answers a notice's data as a JSON string.
  const inviteNotices = async (login: Login) => {
    const { status, body } = await request(b.url).get('/api/notifications').set(auth(login));
    expect(status).toBe(200);
    return (body as { type: string; description: string; data: string }[])
      .filter(({ type }) => type === 'AlbumInvite')
      .map(({ description, data }) => ({ description, albumId: (JSON.parse(data) as { albumId: string }).albumId }));
  };

  const inviteNoticesFor = async (login: Login, albumId: string) => {
    const notices = await inviteNotices(login);
    return notices.filter((notice) => notice.albumId === albumId);
  };

  const candidatesFor = async (login: Login, albumId: string) => {
    const { body } = await request(a.url).get(`/api/albums/${albumId}/share-candidates`).set(auth(login));
    return body as Candidate[];
  };

  beforeAll(async () => {
    const { user, admin } = await seed(b);
    bob = user;
    const { user: danLogin, admin: adminOnA } = await seed(a);
    dan = danLogin;
    ({ user: carol } = await seed(c));
    bethOnB = await seedUser(b, admin, beth);
    erinOnA = await seedUser(a, adminOnA, erin);
  }, 30_000);

  it('shares two albums with Bob and Carol', async () => {
    tripOnA = await createAlbum(trip);
    otherOnA = await createAlbum(other);

    // The loops start in backoff while the stack boots, and A learns of Beth by pulling B.
    const candidates = await vi.waitFor(
      async () => {
        const response = await request(a.url).get(`/api/albums/${tripOnA}/share-candidates`).set(auth(dan));
        const found = response.body as Candidate[];
        expect(found.map(({ name }) => name)).toEqual(expect.arrayContaining([b.user.name, c.user.name, beth.name]));
        return found;
      },
      { timeout: 120_000, interval: 500 },
    );
    const idOf = (user: string) => candidates.find(({ name }) => name === user)!.id;

    await request(a.url)
      .put(`/api/albums/${tripOnA}/users`)
      .set(auth(dan))
      .send({
        albumUsers: [
          { userId: idOf(b.user.name), role: 'editor' },
          { userId: idOf(c.user.name), role: 'viewer' },
        ],
      })
      .expect(200);
    await request(a.url)
      .put(`/api/albums/${otherOnA}/users`)
      .set(auth(dan))
      .send({ albumUsers: [{ userId: idOf(b.user.name), role: 'editor' }] })
      .expect(200);

    await waitForAlbum(b, bob, trip);
    await waitForAlbum(c, carol, trip);
    await waitForAlbum(b, bob, other);
  }, 250_000);

  it('adds Beth to the album on A and C when Bob invites her on B', async () => {
    const onB = await findAlbum(b, bob, trip);

    const { status, body } = await request(b.url)
      .put(`/api/albums/${onB.id}/users`)
      .set(auth(bob))
      .send({ albumUsers: [{ userId: bethOnB.userId, role: 'viewer' }] });

    expect(status).toBe(200);
    expect((body as Detail).albumUsers.map(({ user }) => user.name)).toContain(beth.name);
    expect(await roleOf(a, dan, tripOnA, beth.name)).toBe('viewer');
    const onC = await findAlbum(c, carol, trip);
    await eventually(async () => expect(await roleOf(c, carol, onC.id, beth.name)).toBe('viewer'));
    const { body: albums } = await request(b.url).get('/api/albums').set(auth(bethOnB));
    expect((albums as Album[]).map(({ albumName }) => albumName)).toContain(trip);
  }, 70_000);

  it('tells Beth once, naming Bob, however the album reaches her', async () => {
    const onB = await findAlbum(b, bob, trip);
    await eventually(async () => {
      const notices = await inviteNoticesFor(bethOnB, onB.id);
      expect(notices).toHaveLength(1);
      expect(notices[0].description).toContain(`${b.user.name} shared`);
    });

    // A response carries every change up to one point in A's history, so the pull that
    // brings the rename has already applied the member line, and the one after it has
    // raised that line's effects.
    await rename(`${trip} renamed`);
    await rename(`${trip} renamed again`);

    expect(await inviteNoticesFor(bethOnB, onB.id)).toHaveLength(1);
  }, 70_000);

  it("names an editor on A in Bob's notice when the editor invites him", async () => {
    const teamOnA = await createAlbum(team);
    await request(a.url)
      .put(`/api/albums/${teamOnA}/users`)
      .set(auth(dan))
      .send({ albumUsers: [{ userId: erinOnA.userId, role: 'editor' }] })
      .expect(200);
    const candidates = await candidatesFor(erinOnA, teamOnA);
    const bobId = candidates.find(({ name }) => name === b.user.name)!.id;

    await request(a.url)
      .put(`/api/albums/${teamOnA}/users`)
      .set(auth(erinOnA))
      .send({ albumUsers: [{ userId: bobId, role: 'viewer' }] })
      .expect(200);

    const onB = await waitForAlbum(b, bob, team);
    await eventually(async () => {
      const notices = await inviteNoticesFor(bob, onB.id);
      expect(notices).toHaveLength(1);
      expect(notices[0].description).toContain(`${erin.name} shared`);
    });
  }, 70_000);

  it('refuses on B to add Carol to an album she is not in, since she is indirect there', async () => {
    const onB = await findAlbum(b, bob, tripName);
    const { albumUsers } = await detail(b, bob, onB.id);
    const carolOnB = albumUsers.find(({ user }) => user.name === c.user.name)!;
    const otherOnB = await findAlbum(b, bob, other);

    const { status, body } = await request(b.url)
      .put(`/api/albums/${otherOnB.id}/users`)
      .set(auth(bob))
      .send({ albumUsers: [{ userId: carolOnB.user.id, role: 'viewer' }] });

    expect(status).toBe(400);
    expect(body.message).toBe(refusal);
    const danAndBob = [b.user.name, a.user.name];
    expect(await memberNames(a, dan, otherOnA)).toEqual(danAndBob);
    expect(await memberNames(b, bob, otherOnB.id)).toEqual(danAndBob);
  }, 70_000);
});
