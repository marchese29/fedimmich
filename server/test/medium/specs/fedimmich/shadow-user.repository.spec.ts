import { Kysely, sql } from 'kysely';
import { FedimmichDB } from 'src/fedimmich/peer-sync-base.js';
import {
  InvalidShadowUserError,
  ShadowUserConflictError,
  ShadowUserRepository,
} from 'src/fedimmich/shadow-user.repository.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { getKyselyDB } from 'test/utils.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const input = (overrides: Partial<Parameters<ShadowUserRepository['upsert']>[0]> = {}) => ({
  instance: 'b.example',
  userId: ID,
  name: 'Bob',
  ...overrides,
});

const HANDLE = `${ID}@b.example`;

const opened: Kysely<any>[] = [];

const newDatabase = async () => {
  const db = await getKyselyDB();
  opened.push(db);
  return db;
};

// A second Kysely instance, so a race runs on separate connections, against the same test database.
const connectTo = async (db: Kysely<any>) => {
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
  const url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
  const other = new Kysely<any>(getKyselyConfig({ connectionType: 'url', url }));
  opened.push(other);
  return other;
};

const count = async (db: Kysely<any>, table: string) => {
  const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(table)}`.execute(db);
  return Number(rows[0].n);
};

const insertLocalUser = async (db: Kysely<any>, id: string, email = 'local@example.com') => {
  const group = await db.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
  await db.insertInto('user').values({ id, email, name: 'Local', clusterGroupId: group.id }).execute();
};

const getUser = (db: Kysely<any>, id = ID) =>
  db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

afterAll(async () => {
  await Promise.all(opened.map((db) => db.destroy()));
});

describe(ShadowUserRepository.name, () => {
  let db: Kysely<any>;
  let sut: ShadowUserRepository;

  beforeEach(async () => {
    db = await newDatabase();
    sut = new ShadowUserRepository(db);
  });

  describe('upsert', () => {
    it('creates the cluster group, user and shadow rows', async () => {
      const groups = await count(db, 'cluster_group');

      await expect(sut.upsert(input())).resolves.toBe(true);

      const user = await getUser(db);
      expect(user).toMatchObject({
        email: 'bob@b.example.invalid',
        name: 'Bob',
        password: null,
        oauthId: null,
        pinCode: null,
        storageLabel: null,
        isAdmin: false,
        shouldChangePassword: false,
        profileImagePath: '',
      });
      expect(await sut.get(ID)).toEqual({ userId: ID, instance: 'b.example', handle: HANDLE });
      expect(await count(db, 'cluster_group')).toBe(groups + 1);
    });

    it('updates name, email and avatar on a second call', async () => {
      await sut.upsert(input());
      const users = await count(db, 'user');
      const groups = await count(db, 'cluster_group');
      const changedAt = new Date('2026-01-02T03:04:05.000Z');

      await expect(sut.upsert(input({ name: 'Robert', avatar: { changedAt, extension: 'webp' } }))).resolves.toBe(true);

      expect(await getUser(db)).toMatchObject({
        email: 'robert@b.example.invalid',
        name: 'Robert',
        profileImagePath: `fedimmich://b.example/user/${ID}/${changedAt.getTime()}.webp`,
        profileChangedAt: changedAt,
      });
      expect(await sut.get(ID)).toMatchObject({ handle: HANDLE });
      expect(await count(db, 'user')).toBe(users);
      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it('writes nothing when nothing changed', async () => {
      const avatar = { changedAt: new Date('2026-01-02T03:04:05.000Z'), extension: 'webp' };
      await sut.upsert(input({ avatar }));
      const before = await getUser(db);
      await sut.upsert(input());
      const cleared = await getUser(db);

      await expect(sut.upsert(input())).resolves.toBe(false);

      expect(cleared.updateId).not.toBe(before.updateId);
      expect(await getUser(db)).toEqual(cleared);
    });

    it('leaves the avatar alone when asked to keep it', async () => {
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      await sut.upsert(input({ avatar: { changedAt, extension: 'webp' } }));

      await sut.upsert(input({ name: 'Robert', avatar: 'keep' }));

      expect(await getUser(db)).toMatchObject({ name: 'Robert', profileChangedAt: changedAt });
    });

    it.each([
      ['Ada Lovelace', 'ada-lovelace@b.example.invalid'],
      ['  Zoë_O’Brien!! ', 'zo-o-brien@b.example.invalid'],
      ['ADA', 'ada@b.example.invalid'],
      ['李', `${HANDLE}.invalid`],
      ['', `${HANDLE}.invalid`],
    ])('makes the email of %j %s', async (name, email) => {
      await sut.upsert(input({ name }));

      expect(await getUser(db)).toMatchObject({ email });
    });

    it('uses the handle when the name email is taken, and the name email when it frees up', async () => {
      const local = '00000000-0000-4000-8000-000000000003';
      await insertLocalUser(db, local, 'bob@b.example.invalid');

      await sut.upsert(input());
      expect(await getUser(db)).toMatchObject({ email: `${HANDLE}.invalid` });

      await db.deleteFrom('user').where('id', '=', local).execute();
      await sut.upsert(input());
      expect(await getUser(db)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('uses a port-free host in the email', async () => {
      await sut.upsert(input({ instance: 'b.example:2283' }));

      expect(await getUser(db)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('runs in a given transaction', async () => {
      await expect(
        db.transaction().execute(async (trx) => {
          await sut.upsert(input(), trx as unknown as Kysely<FedimmichDB>);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');

      expect(await sut.get(ID)).toBeUndefined();
    });

    it("refuses a local user's ID", async () => {
      await insertLocalUser(db, ID);

      await expect(sut.upsert(input())).rejects.toBeInstanceOf(ShadowUserConflictError);
      expect(await sut.get(ID)).toBeUndefined();
    });

    it("refuses another instance's user ID", async () => {
      await sut.upsert(input());

      await expect(sut.upsert(input({ instance: 'c.example' }))).rejects.toBeInstanceOf(ShadowUserConflictError);
      expect(await sut.get(ID)).toMatchObject({ instance: 'b.example' });
    });

    it.each([
      ['a bad instance', { instance: 'B.example' }],
      ['a bad user ID', { userId: 'not-a-uuid' }],
      ['a bad avatar extension', { avatar: { changedAt: new Date(), extension: '../x' } }],
    ])('refuses %s', async (_, overrides) => {
      await expect(sut.upsert(input(overrides))).rejects.toThrow();
      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
    });

    it('names the validation error', async () => {
      await expect(sut.upsert(input({ instance: 'B.example' }))).rejects.toBeInstanceOf(InvalidShadowUserError);
    });

    it('accepts an instance with a port and makes a handle without one', async () => {
      await sut.upsert(input({ instance: 'b.example:2283' }));

      expect(await sut.get(ID)).toMatchObject({ instance: 'b.example:2283', handle: HANDLE });
    });

    it('leaves no cluster group behind when the insert fails', async () => {
      // Both emails taken, so the insert breaks the unique email constraint.
      await insertLocalUser(db, '00000000-0000-4000-8000-000000000001', 'bob@b.example.invalid');
      await insertLocalUser(db, '00000000-0000-4000-8000-000000000004', `${HANDLE}.invalid`);
      const groups = await count(db, 'cluster_group');

      await expect(sut.upsert(input())).rejects.toThrow();

      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it('leaves one user when two connections race on a new ID', async () => {
      const other = new ShadowUserRepository(await connectTo(db));
      const users = await count(db, 'user');

      await Promise.all([sut.upsert(input({ name: 'One' })), other.upsert(input({ name: 'Two' }))]);

      expect(await count(db, 'user')).toBe(users + 1);
      expect(await count(db, 'fedimmich_shadow_user')).toBe(1);
    });
  });

  describe('isShadow', () => {
    it('is true for a shadow user and false for a local user', async () => {
      const local = '00000000-0000-4000-8000-000000000002';
      await insertLocalUser(db, local);
      await sut.upsert(input());

      expect(await sut.isShadow(ID)).toBe(true);
      expect(await sut.isShadow(local)).toBe(false);
    });
  });

  describe('isIndirect', () => {
    it('follows the trusted list with no write between', async () => {
      await sut.upsert(input());

      expect(await sut.isIndirect(ID, [])).toBe(true);
      expect(await sut.isIndirect(ID, ['b.example'])).toBe(false);
      expect(await sut.isIndirect(ID, ['c.example'])).toBe(true);
    });

    it('is false for a local user', async () => {
      await insertLocalUser(db, ID);

      expect(await sut.isIndirect(ID, [])).toBe(false);
    });
  });

  describe('delete', () => {
    it("deletes the instance's own user", async () => {
      await sut.upsert(input());

      await expect(sut.delete(ID, 'b.example')).resolves.toBe(true);
      expect(await count(db, 'user')).toBe(0);
    });

    it("refuses another instance's user and a local user", async () => {
      const local = '00000000-0000-4000-8000-000000000005';
      await insertLocalUser(db, local);
      await sut.upsert(input());

      await expect(sut.delete(ID, 'c.example')).resolves.toBe(false);
      await expect(sut.delete(local, 'b.example')).resolves.toBe(false);
      expect(await count(db, 'user')).toBe(2);
    });
  });

  describe('clearAvatars', () => {
    const changedAt = new Date('2026-01-02T03:04:05.000Z');
    const avatar = { changedAt, extension: 'webp' };
    const C = '00000000-0000-4000-8000-000000000006';

    it('empties avatars of instances off the list and returns their paths', async () => {
      await sut.upsert(input({ avatar }));
      await sut.upsert(input({ instance: 'c.example', userId: C, name: 'Cy', avatar }));

      const paths = await sut.clearAvatars(['c.example']);

      expect(paths).toEqual([`fedimmich://b.example/user/${ID}/${changedAt.getTime()}.webp`]);
      const cleared = await getUser(db);
      expect(cleared.profileImagePath).toBe('');
      expect(cleared.profileChangedAt).not.toEqual(changedAt);
      expect(await getUser(db, C)).toMatchObject({ profileImagePath: expect.stringContaining('c.example') });
    });

    it('empties all with an empty list, and returns nothing the second time', async () => {
      await sut.upsert(input({ avatar }));
      await sut.upsert(input({ instance: 'c.example', userId: C, name: 'Cy', avatar }));

      expect(await sut.clearAvatars([])).toHaveLength(2);
      expect(await sut.clearAvatars([])).toEqual([]);
    });

    it('leaves local users alone', async () => {
      await insertLocalUser(db, C);
      await db.updateTable('user').set({ profileImagePath: '/data/profile/x.png' }).execute();

      expect(await sut.clearAvatars([])).toEqual([]);
      expect(await getUser(db, C)).toMatchObject({ profileImagePath: '/data/profile/x.png' });
    });
  });

  it('removes the shadow row with the user', async () => {
    await sut.upsert(input());

    await db.deleteFrom('user').where('id', '=', ID).execute();

    expect(await sut.get(ID)).toBeUndefined();
  });
});
