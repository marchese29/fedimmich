import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PeerApplyRepository } from 'src/fedimmich/peer-apply.repository.js';
import { PeerApplyService, PeerSyncResetError } from 'src/fedimmich/peer-apply.service.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { InvalidAckError, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const L = 'l.example';
const P = 'p.example';
const T = 't.example';
const U = 'u.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', L);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${P},${T}`);
});

let ackCount = 0;
/** A v7-shaped UUID that grows with each call, for acks. */
const nextAck = (type: Parameters<typeof toAck>[0]) =>
  toAck(type, `019b7a2c-8000-7000-8000-${(++ackCount).toString(16).padStart(12, '0')}`);

const userLine = (id: string, instance: string, name = 'Name', extra: Record<string, unknown> = {}) => ({
  type: 'user',
  data: { id, instance, name, deletedAt: null, ...extra },
  ack: instance === P ? nextAck('user') : undefined,
});

const userDelete = (userId: string) => ({ type: 'userDelete', data: { userId }, ack: nextAck('userDelete') });

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const shadowUsers = new ShadowUserRepository(db);
  const cursors = new PeerCursorRepository(db);
  const evict = vi.fn();
  const sut = new PeerApplyService(
    new PeerApplyRepository(db),
    shadowUsers,
    cursors,
    { evict } as unknown as Resolver,
    LoggingRepository.create(),
  );

  /** Applies the lines and a closing ack; returns the lines' outcomes. */
  const apply = async (...lines: unknown[]) => {
    const outcomes = await sut.applyBatch(P, [...lines, { type: 'ack', data: {}, ack: nextAck('complete') }]);
    return outcomes.slice(0, -1);
  };

  const getUser = (id: string) => db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirst();

  const newShadow = async (instance: string, name = 'Shadow', avatar?: { changedAt: Date; extension: string }) => {
    const userId = randomUUID();
    await shadowUsers.upsert({ instance, userId, name, avatar });
    return (await getUser(userId))!;
  };

  return { ctx, sut, shadowUsers, cursors, evict, apply, getUser, newShadow };
};

const applied = (type: string, id?: string) => ({ type, id, outcome: 'applied' });
const unchanged = (id: string) => ({ type: 'user', id, outcome: 'unchanged' });
const skipped = (type: string, id: string | undefined, reason: string) => ({ type, id, outcome: 'skipped', reason });

describe('user lines', () => {
  describe("the peer's own user", () => {
    it('creates the shadow user with its avatar', async () => {
      const { apply, getUser, shadowUsers } = setup();
      const id = randomUUID();
      const changedAt = '2026-01-02T03:04:05.000Z';

      const outcomes = await apply(userLine(id, P, 'Bob', { avatar: { changedAt, extension: 'png' } }));

      expect(outcomes).toEqual([applied('user', id)]);
      expect(await shadowUsers.get(id)).toMatchObject({ instance: P });
      expect(await getUser(id)).toMatchObject({
        name: 'Bob',
        profileImagePath: `fedimmich://${P}/user/${id}/${new Date(changedAt).getTime()}.png`,
      });
    });

    it('updates the name and is unchanged the second time', async () => {
      const { apply, getUser } = setup();
      const id = randomUUID();
      await apply(userLine(id, P, 'Bob'));

      expect(await apply(userLine(id, P, 'Robert'))).toEqual([applied('user', id)]);
      const before = await getUser(id);
      expect(await apply(userLine(id, P, 'Robert'))).toEqual([unchanged(id)]);

      expect(await getUser(id)).toEqual(before);
      expect(before).toMatchObject({ name: 'Robert' });
    });

    it('ignores deletedAt', async () => {
      const { apply, getUser } = setup();
      const id = randomUUID();

      await apply(userLine(id, P, 'Bob', { deletedAt: '2026-01-01T00:00:00.000Z' }));

      expect(await getUser(id)).toMatchObject({ deletedAt: null });
    });

    it("refuses a local user's ID", async () => {
      const { apply, ctx, getUser } = setup();
      const { user } = await ctx.newUser();
      const before = await getUser(user.id);

      expect(await apply(userLine(user.id, P, 'Bob'))).toEqual([skipped('user', user.id, 'user_id_taken')]);
      expect(await getUser(user.id)).toEqual(before);
    });

    it("refuses another instance's user", async () => {
      const { apply, getUser, newShadow, shadowUsers } = setup();
      const user = await newShadow(T);

      expect(await apply(userLine(user.id, P, 'Bob'))).toEqual([skipped('user', user.id, 'user_id_taken')]);
      expect(await getUser(user.id)).toEqual(user);
      expect(await shadowUsers.get(user.id)).toMatchObject({ instance: T });
    });
  });

  describe('a co-member of a third instance', () => {
    it('is created without an avatar when absent, from an instance off the list', async () => {
      const { apply, getUser, shadowUsers } = setup();
      const id = randomUUID();
      const avatar = { changedAt: '2026-01-02T03:04:05.000Z', extension: 'png' };

      expect(await apply(userLine(id, U, 'Cy', { avatar }))).toEqual([applied('user', id)]);
      expect(await shadowUsers.get(id)).toMatchObject({ instance: U });
      expect(await getUser(id)).toMatchObject({ name: 'Cy', profileImagePath: '' });
    });

    it('has its name updated, avatar kept, when its instance is off the list', async () => {
      const { apply, getUser, newShadow } = setup();
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      const user = await newShadow(U, 'Cy', { changedAt, extension: 'png' });

      expect(await apply(userLine(user.id, U, 'Cyril'))).toEqual([applied('user', user.id)]);
      expect(await getUser(user.id)).toMatchObject({
        name: 'Cyril',
        profileImagePath: user.profileImagePath,
        profileChangedAt: changedAt,
      });
    });

    it('is created when absent, from an instance on the list', async () => {
      const { apply, shadowUsers } = setup();
      const id = randomUUID();

      expect(await apply(userLine(id, T, 'Tess'))).toEqual([applied('user', id)]);
      expect(await shadowUsers.get(id)).toMatchObject({ instance: T });
    });

    it('is left untouched when present, from an instance on the list', async () => {
      const { apply, getUser, newShadow } = setup();
      const user = await newShadow(T, 'Tess', { changedAt: new Date('2026-01-02T03:04:05.000Z'), extension: 'png' });

      expect(await apply(userLine(user.id, T, 'Mallory'))).toEqual([unchanged(user.id)]);
      expect(await getUser(user.id)).toEqual(user);
    });

    it("refuses this instance's own users", async () => {
      const { apply, ctx, getUser } = setup();
      const { user } = await ctx.newUser();
      const absent = randomUUID();

      expect(await apply(userLine(user.id, L, 'Mallory'), userLine(absent, L))).toEqual([
        skipped('user', user.id, 'own_instance'),
        skipped('user', absent, 'own_instance'),
      ]);
      expect(await getUser(user.id)).toMatchObject({ name: user.name });
      expect(await getUser(absent)).toBeUndefined();
    });

    it("refuses a local user's ID and another instance's user", async () => {
      const { apply, ctx, getUser, newShadow } = setup();
      const { user: local } = await ctx.newUser();
      const other = await newShadow(T);

      expect(await apply(userLine(local.id, U, 'Mallory'), userLine(other.id, U, 'Mallory'))).toEqual([
        skipped('user', local.id, 'user_id_taken'),
        skipped('user', other.id, 'user_id_taken'),
      ]);
      expect(await getUser(local.id)).toMatchObject({ name: local.name });
      expect(await getUser(other.id)).toEqual(other);
    });
  });
});

describe('userDelete lines', () => {
  it("deletes the peer's user", async () => {
    const { apply, getUser, newShadow } = setup();
    const user = await newShadow(P);

    expect(await apply(userDelete(user.id))).toEqual([applied('userDelete', user.id)]);
    expect(await getUser(user.id)).toBeUndefined();
  });

  it("skips a local user and another instance's user", async () => {
    const { apply, ctx, getUser, newShadow } = setup();
    const { user: local } = await ctx.newUser();
    const other = await newShadow(T);

    expect(await apply(userDelete(local.id), userDelete(other.id))).toEqual([
      skipped('userDelete', local.id, 'not_ours'),
      skipped('userDelete', other.id, 'not_ours'),
    ]);
    expect(await getUser(local.id)).toBeDefined();
    expect(await getUser(other.id)).toEqual(other);
  });
});

describe('the batch', () => {
  it('saves the latest ack of each type, skipped lines included', async () => {
    const { sut, cursors } = setup();
    const first = randomUUID();
    const lines = [userLine(first, P), userLine(randomUUID(), L), userDelete(randomUUID())];
    lines[1].ack = nextAck('user');
    const complete = nextAck('complete');

    await sut.applyBatch(P, [...lines, { type: 'complete', data: {}, ack: complete }]);

    expect(await cursors.getAll(P)).toEqual(expect.arrayContaining([lines[1].ack, lines[2].ack, complete]));
    expect(await cursors.getAll(P)).not.toContain(lines[0].ack);
  });

  it('skips a line that fails validation and applies the rest', async () => {
    const { apply, getUser } = setup();
    const [before, bad, after] = [randomUUID(), randomUUID(), randomUUID()];

    const outcomes = await apply(
      userLine(before, P),
      userLine(bad, 'Bad_Host'),
      { type: 'bogus', data: {} },
      userLine(after, P),
    );

    expect(outcomes).toEqual([
      applied('user', before),
      skipped('user', bad, 'invalid_line'),
      skipped('bogus', undefined, 'invalid_line'),
      applied('user', after),
    ]);
    expect(await getUser(bad)).toBeUndefined();
    expect(await getUser(after)).toBeDefined();
  });

  it('skips a line Postgres rejects, applies the lines around it, and moves the cursor', async () => {
    const { apply, cursors, getUser, shadowUsers } = setup();
    const [before, rejected, after] = [randomUUID(), randomUUID(), randomUUID()];
    const upsert = shadowUsers.upsert.bind(shadowUsers);
    vi.spyOn(shadowUsers, 'upsert').mockImplementation(async (input, trx) => {
      if (input.userId === rejected) {
        await upsert(input, trx);
        await sql`SELECT 1 / 0`.execute(trx!);
      }
      return upsert(input, trx);
    });
    const line = userLine(rejected, P);

    // The co-member line after it carries no ack, so the rejected line's ack is the last user ack.
    const outcomes = await apply(userLine(before, P), line, userLine(after, U));

    expect(outcomes).toEqual([
      applied('user', before),
      skipped('user', rejected, 'rejected_by_database'),
      applied('user', after),
    ]);
    expect(await getUser(before)).toBeDefined();
    expect(await getUser(rejected)).toBeUndefined();
    expect(await getUser(after)).toBeDefined();
    expect(await cursors.getAll(P)).toContain(line.ack);
  });

  it('rolls back the whole batch on any other error', async () => {
    const { apply, cursors, getUser, shadowUsers } = setup();
    const [before, failing] = [randomUUID(), randomUUID()];
    const upsert = shadowUsers.upsert.bind(shadowUsers);
    vi.spyOn(shadowUsers, 'upsert').mockImplementation((input, trx) => {
      if (input.userId === failing) {
        throw new Error('connection lost');
      }
      return upsert(input, trx);
    });
    const saved = await cursors.getAll(P);

    await expect(apply(userLine(before, P), userLine(failing, P))).rejects.toThrow('connection lost');

    expect(await getUser(before)).toBeUndefined();
    expect(await cursors.getAll(P)).toEqual(saved);
  });

  it('throws on a reset, writing nothing', async () => {
    const { apply, getUser } = setup();
    const id = randomUUID();

    await expect(apply(userLine(id, P), { type: 'reset', data: {} })).rejects.toBeInstanceOf(PeerSyncResetError);
    expect(await getUser(id)).toBeUndefined();
  });

  it('throws when the batch does not end on an acked line', async () => {
    const { sut, getUser } = setup();
    const id = randomUUID();

    await expect(sut.applyBatch(P, [userLine(id, P), userLine(randomUUID(), U)])).rejects.toThrow(/acked/);
    expect(await getUser(id)).toBeUndefined();
  });

  it('throws on a bad ack, writing nothing', async () => {
    const { apply, getUser } = setup();
    const id = randomUUID();

    await expect(apply(userLine(id, P), { type: 'ack', data: {}, ack: 'user|nope|' })).rejects.toBeInstanceOf(
      InvalidAckError,
    );
    expect(await getUser(id)).toBeUndefined();
  });

  it('refuses a peer that is not on the list, and an instance with no name', async () => {
    const { sut } = setup();
    const line = { type: 'ack', data: {}, ack: nextAck('complete') };

    await expect(sut.applyBatch(U, [line])).rejects.toThrow(/not a trusted instance/);
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);
    await expect(sut.applyBatch(P, [line])).rejects.toThrow(/no name/);
  });

  it('skips line types it does not handle yet', async () => {
    const { apply } = setup();
    const link = { type: 'link', data: { albumId: randomUUID(), assetId: randomUUID() }, ack: nextAck('link') };

    expect(await apply(link)).toEqual([skipped('link', link.data.albumId, 'unsupported')]);
  });
});

describe('clearAvatars', () => {
  it('evicts the avatars of users whose instance left the list', async () => {
    const { sut, evict, newShadow, getUser } = setup();
    const avatar = { changedAt: new Date('2026-01-02T03:04:05.000Z'), extension: 'png' };
    const gone = await newShadow(U, 'Gone', avatar);
    const kept = await newShadow(T, 'Kept', avatar);

    await sut.clearAvatars();

    expect(evict).toHaveBeenCalledWith(gone.profileImagePath);
    expect(evict).not.toHaveBeenCalledWith(kept.profileImagePath);
    expect(await getUser(gone.id)).toMatchObject({ profileImagePath: '' });
  });
});
