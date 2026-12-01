import { Kysely, sql } from 'kysely';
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
  handle: 'bob@b.example',
  name: 'Bob',
  ...overrides,
});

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

const insertLocalUser = async (db: Kysely<any>, id: string) => {
  const group = await db.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
  await db
    .insertInto('user')
    .values({ id, email: 'local@example.com', name: 'Local', clusterGroupId: group.id })
    .execute();
};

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

      await sut.upsert(input());

      const user = await db.selectFrom('user').selectAll().where('id', '=', ID).executeTakeFirstOrThrow();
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
      expect(await sut.get(ID)).toEqual({ userId: ID, instance: 'b.example', handle: 'bob@b.example' });
      expect(await count(db, 'cluster_group')).toBe(groups + 1);
    });

    it('updates name, handle, email and avatar on a second call', async () => {
      await sut.upsert(input());
      const users = await count(db, 'user');
      const groups = await count(db, 'cluster_group');
      const changedAt = new Date('2026-01-02T03:04:05.000Z');

      await sut.upsert(input({ handle: 'robert@b.example', name: 'Robert', avatar: { changedAt, extension: 'webp' } }));

      const user = await db.selectFrom('user').selectAll().where('id', '=', ID).executeTakeFirstOrThrow();
      expect(user).toMatchObject({
        email: 'robert@b.example.invalid',
        name: 'Robert',
        profileImagePath: `fedimmich://b.example/user/${ID}/${changedAt.getTime()}.webp`,
        profileChangedAt: changedAt,
      });
      expect(await sut.get(ID)).toMatchObject({ handle: 'robert@b.example' });
      expect(await count(db, 'user')).toBe(users);
      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it("refuses a local user's ID", async () => {
      await insertLocalUser(db, ID);

      await expect(sut.upsert(input())).rejects.toBeInstanceOf(ShadowUserConflictError);
      expect(await sut.get(ID)).toBeUndefined();
    });

    it("refuses another instance's user ID", async () => {
      await sut.upsert(input());

      await expect(sut.upsert(input({ instance: 'c.example', handle: 'bob@c.example' }))).rejects.toBeInstanceOf(
        ShadowUserConflictError,
      );
      expect(await sut.get(ID)).toMatchObject({ instance: 'b.example' });
    });

    it.each([
      ['a handle on another host', { handle: 'bob@c.example' }],
      ['a handle with a port', { instance: 'b.example:2283', handle: 'bob@b.example:2283' }],
      ['a handle with no local part', { handle: '@b.example' }],
      ['a handle with two @', { handle: 'a@bob@b.example' }],
      ['a bad instance', { instance: 'B.example', handle: 'bob@B.example' }],
      ['a bad user ID', { userId: 'not-a-uuid' }],
      ['a bad avatar extension', { avatar: { changedAt: new Date(), extension: '../x' } }],
    ])('refuses %s', async (_, overrides) => {
      await expect(sut.upsert(input(overrides))).rejects.toThrow();
      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
    });

    it('names the handle error', async () => {
      await expect(sut.upsert(input({ handle: 'bob@c.example' }))).rejects.toBeInstanceOf(InvalidShadowUserError);
    });

    it('accepts an instance with a port and a handle without one', async () => {
      await sut.upsert(input({ instance: 'b.example:2283' }));

      expect(await sut.get(ID)).toMatchObject({ instance: 'b.example:2283', handle: 'bob@b.example' });
    });

    it('leaves no cluster group behind when the insert fails', async () => {
      await insertLocalUser(db, '00000000-0000-4000-8000-000000000001');
      await db.updateTable('user').set({ email: 'bob@b.example.invalid' }).execute();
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

  it('removes the shadow row with the user', async () => {
    await sut.upsert(input());

    await db.deleteFrom('user').where('id', '=', ID).execute();

    expect(await sut.get(ID)).toBeUndefined();
  });
});
