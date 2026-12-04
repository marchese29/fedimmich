import { Kysely, sql } from 'kysely';
import {
  InvalidShadowUserError,
  ShadowUserConflictError,
  ShadowUserRepository,
} from 'src/fedimmich/shadow-user.repository.js';
import { DB } from 'src/schema/index.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { getKyselyDB } from 'test/utils.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER_ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456780';
const input = (overrides: Partial<Parameters<ShadowUserRepository['upsert']>[0]> = {}) => ({
  instance: 'b.example',
  userId: ID,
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

const insertLocalUser = async (db: Kysely<any>, id: string, email = 'local@example.com') => {
  const group = await db.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
  await db.insertInto('user').values({ id, email, name: 'Local', clusterGroupId: group.id }).execute();
};

const getUser = (db: Kysely<any>, id: string) =>
  db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

afterAll(async () => {
  await Promise.all(opened.map((db) => db.destroy()));
});

describe(ShadowUserRepository.name, () => {
  let db: Kysely<DB>;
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
        deletedAt: null,
      });
      expect(await sut.get(ID)).toEqual({ userId: ID, instance: 'b.example', handle: `${ID}@b.example` });
      expect(await count(db, 'cluster_group')).toBe(groups + 1);
    });

    it('updates name, email and avatar on a second call', async () => {
      await sut.upsert(input());
      const users = await count(db, 'user');
      const groups = await count(db, 'cluster_group');
      const changedAt = new Date('2026-01-02T03:04:05.000Z');

      await sut.upsert(input({ name: 'Robert', avatar: { changedAt, extension: 'webp' } }));

      expect(await getUser(db, ID)).toMatchObject({
        email: 'robert@b.example.invalid',
        name: 'Robert',
        profileImagePath: `fedimmich://b.example/user/${ID}/${changedAt.getTime()}.webp`,
        profileChangedAt: changedAt,
      });
      expect(await count(db, 'user')).toBe(users);
      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it('uses the handle as the email when the slug address is taken, deleted users included', async () => {
      await sut.upsert(input({ userId: OTHER_ID, deletedAt: new Date() }));

      await sut.upsert(input());

      expect(await getUser(db, OTHER_ID)).toMatchObject({ email: 'bob@b.example.invalid' });
      expect(await getUser(db, ID)).toMatchObject({ email: `${ID}@b.example.invalid` });
    });

    it('uses the handle as the email when the slug is empty', async () => {
      await sut.upsert(input({ name: '李小龙' }));

      expect(await getUser(db, ID)).toMatchObject({ email: `${ID}@b.example.invalid`, name: '李小龙' });
    });

    it('keeps its own slug address on a second call', async () => {
      await sut.upsert(input());
      await sut.upsert(input());

      expect(await getUser(db, ID)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('does not rewrite an unchanged row', async () => {
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      for (const avatar of [undefined, { changedAt, extension: 'webp' }]) {
        await sut.upsert(input({ avatar }));
        const before = await getUser(db, ID);

        await sut.upsert(input({ avatar }));

        const after = await getUser(db, ID);
        expect(after.updateId).toBe(before.updateId);
        expect(after.profileChangedAt).toEqual(before.profileChangedAt);
      }
    });

    it('moves profileChangedAt when an avatar is cleared', async () => {
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      await sut.upsert(input({ avatar: { changedAt, extension: 'webp' } }));

      await sut.upsert(input());

      const user = await getUser(db, ID);
      expect(user.profileImagePath).toBe('');
      expect(user.profileChangedAt.getTime()).toBeGreaterThan(changedAt.getTime());
    });

    it('sets and clears deletedAt', async () => {
      const deletedAt = new Date('2026-01-02T03:04:05.000Z');

      await sut.upsert(input({ deletedAt }));
      expect(await getUser(db, ID)).toMatchObject({ deletedAt });

      await sut.upsert(input({ deletedAt: null }));
      expect(await getUser(db, ID)).toMatchObject({ deletedAt: null });
    });

    it("rolls back with the caller's transaction", async () => {
      await expect(
        db.transaction().execute(async (trx) => {
          await sut.upsert(input(), trx);
          expect(await sut.get(ID, trx)).toBeDefined();
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');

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
      await expect(sut.upsert(input({ userId: 'not-a-uuid' }))).rejects.toBeInstanceOf(InvalidShadowUserError);
    });

    it('builds a handle and email without the port', async () => {
      await sut.upsert(input({ instance: 'b.example:2283' }));

      expect(await sut.get(ID)).toMatchObject({ instance: 'b.example:2283', handle: `${ID}@b.example` });
      expect(await getUser(db, ID)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('leaves no cluster group behind when the insert fails', async () => {
      await insertLocalUser(db, '00000000-0000-4000-8000-000000000001', `${ID}@b.example.invalid`);
      const groups = await count(db, 'cluster_group');

      await expect(sut.upsert(input({ name: '' }))).rejects.toThrow();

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
    let remove: (userId: string, instance: string) => Promise<boolean>;

    beforeEach(() => {
      remove = (userId, instance) => db.transaction().execute((trx) => sut.delete(userId, instance, trx));
    });

    it('deletes a shadow user of the instance', async () => {
      await sut.upsert(input());

      await expect(remove(ID, 'b.example')).resolves.toBe(true);

      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
      expect(await db.selectFrom('user').where('id', '=', ID).executeTakeFirst()).toBeUndefined();
    });

    it("leaves another instance's shadow user and a local user", async () => {
      const local = '00000000-0000-4000-8000-000000000003';
      await insertLocalUser(db, local);
      await sut.upsert(input());

      await expect(remove(ID, 'c.example')).resolves.toBe(false);
      await expect(remove(local, 'b.example')).resolves.toBe(false);

      expect(await sut.get(ID)).toBeDefined();
      expect(await getUser(db, local)).toBeDefined();
    });
  });

  it('removes the shadow row with the user', async () => {
    await sut.upsert(input());

    await db.deleteFrom('user').where('id', '=', ID).execute();

    expect(await sut.get(ID)).toBeUndefined();
  });
});
