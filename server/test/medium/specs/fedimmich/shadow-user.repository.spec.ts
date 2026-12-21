import { Kysely, sql } from 'kysely';
import { InvalidShadowUserError, ShadowUserInput, ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { DB } from 'src/schema/index.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { getKyselyDB } from 'test/utils.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER_ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456780';
const input = (overrides: Partial<ShadowUserInput> = {}): ShadowUserInput => ({
  instance: 'b.example',
  remoteId: ID,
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
  const other = new Kysely<DB>(getKyselyConfig({ connectionType: 'url', url }));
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
  let upsert: (value: ShadowUserInput, on?: Kysely<DB>) => Promise<string>;
  let find: (instance: string, remoteId: string) => Promise<unknown>;

  beforeEach(async () => {
    db = await newDatabase();
    sut = new ShadowUserRepository(db);
    upsert = (value, on = db) =>
      on.transaction().execute(async (trx) => {
        const repository = new ShadowUserRepository(on);
        const shadow = await repository.findForWrite(trx, value.instance, value.remoteId);
        return shadow ? repository.update(trx, shadow, value) : repository.create(trx, value);
      });
    find = (instance, remoteId) => sut.find(db, instance, remoteId);
  });

  describe('upsert', () => {
    it('creates the cluster group, user and shadow rows under a local ID', async () => {
      const groups = await count(db, 'cluster_group');

      const userId = await upsert(input());

      expect(userId).not.toBe(ID);
      expect(await getUser(db, userId)).toMatchObject({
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
      expect(await sut.get(userId)).toEqual({ userId, instance: 'b.example', remoteId: ID, handle: `${ID}@b.example` });
      expect(await find('b.example', ID)).toEqual(await sut.get(userId));
      expect(await count(db, 'cluster_group')).toBe(groups + 1);
    });

    it('updates name, email and avatar on a second call', async () => {
      const userId = await upsert(input());
      const users = await count(db, 'user');
      const groups = await count(db, 'cluster_group');
      const changedAt = new Date('2026-01-02T03:04:05.000Z');

      await expect(upsert(input({ name: 'Robert', avatar: { changedAt, extension: 'webp' } }))).resolves.toBe(userId);

      expect(await getUser(db, userId)).toMatchObject({
        email: 'robert@b.example.invalid',
        name: 'Robert',
        profileImagePath: `fedimmich://b.example/user/${ID}/${changedAt.getTime()}.webp`,
        profileChangedAt: changedAt,
      });
      expect(await count(db, 'user')).toBe(users);
      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it('keeps the same remote ID on two instances apart', async () => {
      const first = await upsert(input());
      const second = await upsert(input({ instance: 'c.example' }));

      expect(second).not.toBe(first);
      expect(await sut.get(first)).toMatchObject({ instance: 'b.example', remoteId: ID });
      expect(await sut.get(second)).toMatchObject({ instance: 'c.example', remoteId: ID });
    });

    it('leaves a local user whose ID is the remote ID alone', async () => {
      await insertLocalUser(db, ID);

      const userId = await upsert(input());

      expect(userId).not.toBe(ID);
      expect(await getUser(db, ID)).toMatchObject({ name: 'Local' });
      expect(await sut.isShadow(ID)).toBe(false);
    });

    it('uses the handle as the email when the slug address is taken, deleted users included', async () => {
      const other = await upsert(input({ remoteId: OTHER_ID, deletedAt: new Date() }));

      const userId = await upsert(input());

      expect(await getUser(db, other)).toMatchObject({ email: 'bob@b.example.invalid' });
      expect(await getUser(db, userId)).toMatchObject({ email: `${ID}@b.example.invalid` });
    });

    it('uses the handle as the email when the slug is empty', async () => {
      const userId = await upsert(input({ name: '李小龙' }));

      expect(await getUser(db, userId)).toMatchObject({ email: `${ID}@b.example.invalid`, name: '李小龙' });
    });

    it('keeps its own slug address on a second call', async () => {
      await upsert(input());
      const userId = await upsert(input());

      expect(await getUser(db, userId)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('does not rewrite an unchanged row', async () => {
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      for (const avatar of [undefined, { changedAt, extension: 'webp' }]) {
        const userId = await upsert(input({ avatar }));
        const before = await getUser(db, userId);

        await upsert(input({ avatar }));

        const after = await getUser(db, userId);
        expect(after.updateId).toBe(before.updateId);
        expect(after.profileChangedAt).toEqual(before.profileChangedAt);
      }
    });

    it('moves profileChangedAt when an avatar is cleared', async () => {
      const changedAt = new Date('2026-01-02T03:04:05.000Z');
      const userId = await upsert(input({ avatar: { changedAt, extension: 'webp' } }));

      await upsert(input());

      const user = await getUser(db, userId);
      expect(user.profileImagePath).toBe('');
      expect(user.profileChangedAt.getTime()).toBeGreaterThan(changedAt.getTime());
    });

    it('sets and clears deletedAt', async () => {
      const deletedAt = new Date('2026-01-02T03:04:05.000Z');

      const userId = await upsert(input({ deletedAt }));
      expect(await getUser(db, userId)).toMatchObject({ deletedAt });

      await upsert(input({ deletedAt: null }));
      expect(await getUser(db, userId)).toMatchObject({ deletedAt: null });
    });

    it("rolls back with the caller's transaction", async () => {
      await expect(
        db.transaction().execute(async (trx) => {
          await sut.create(trx, input());
          expect(await sut.find(trx, 'b.example', ID)).toBeDefined();
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');

      expect(await find('b.example', ID)).toBeUndefined();
    });

    it('refuses to run outside a transaction', async () => {
      await expect(sut.create(db, input())).rejects.toThrow('inside a transaction');
      await expect(sut.findForWrite(db, 'b.example', ID)).rejects.toThrow('inside a transaction');
      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
    });

    it.each([
      ['a bad instance', { instance: 'B.example' }],
      ['a bad remote ID', { remoteId: 'not-a-uuid' }],
      ['a bad avatar extension', { avatar: { changedAt: new Date(), extension: '../x' } }],
    ])('refuses %s', async (_, overrides) => {
      await expect(upsert(input(overrides))).rejects.toThrow();
      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
    });

    it('names the validation error', async () => {
      await expect(upsert(input({ remoteId: 'not-a-uuid' }))).rejects.toBeInstanceOf(InvalidShadowUserError);
    });

    it('builds a handle and email without the port', async () => {
      const userId = await upsert(input({ instance: 'b.example:2283' }));

      expect(await sut.get(userId)).toMatchObject({ instance: 'b.example:2283', handle: `${ID}@b.example` });
      expect(await getUser(db, userId)).toMatchObject({ email: 'bob@b.example.invalid' });
    });

    it('leaves no cluster group behind when the insert fails', async () => {
      await insertLocalUser(db, '00000000-0000-4000-8000-000000000001', `${ID}@b.example.invalid`);
      const groups = await count(db, 'cluster_group');

      await expect(upsert(input({ name: '' }))).rejects.toThrow();

      expect(await count(db, 'cluster_group')).toBe(groups);
    });

    it('leaves one user when two connections race on a new remote ID', async () => {
      const other = await connectTo(db);
      const users = await count(db, 'user');

      await Promise.all([upsert(input({ name: 'One' })), upsert(input({ name: 'Two' }), other)]);

      expect(await count(db, 'user')).toBe(users + 1);
      expect(await count(db, 'fedimmich_shadow_user')).toBe(1);
    });
  });

  describe('findUser', () => {
    it('answers a shadow user by its instance and remote ID, and a local user by its ID on this instance', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const local = '00000000-0000-4000-8000-000000000002';
      await insertLocalUser(db, local);
      const userId = await upsert(input());

      await expect(
        db.transaction().execute((trx) => sut.findUser(trx, { instance: 'b.example', userId: ID })),
      ).resolves.toEqual({
        userId,
        isLocal: false,
      });
      await expect(
        db.transaction().execute((trx) => sut.findUser(trx, { instance: 'a.example', userId: local })),
      ).resolves.toEqual({
        userId: local,
        isLocal: true,
      });
      await expect(
        db.transaction().execute((trx) => sut.findUser(trx, { instance: 'a.example', userId })),
      ).resolves.toBeUndefined();
      await expect(
        db.transaction().execute((trx) => sut.findUser(trx, { instance: 'c.example', userId: ID })),
      ).resolves.toBeUndefined();
      vi.unstubAllEnvs();
    });
  });

  describe('isShadow', () => {
    it('is true for a shadow user and false for a local user', async () => {
      const local = '00000000-0000-4000-8000-000000000002';
      await insertLocalUser(db, local);
      const userId = await upsert(input());

      expect(await sut.isShadow(userId)).toBe(true);
      expect(await sut.isShadow(local)).toBe(false);
    });
  });

  describe('originOf', () => {
    it("is a shadow user's instance and remote ID, and a local user as this instance", async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
      const local = '00000000-0000-4000-8000-000000000002';
      await insertLocalUser(db, local);
      const userId = await upsert(input());

      await expect(sut.originOf(userId)).resolves.toEqual({ userId: ID, instance: 'b.example' });
      await expect(sut.originOf(local)).resolves.toEqual({ userId: local, instance: 'a.example' });
      vi.unstubAllEnvs();
    });
  });

  describe('hasIndirect', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('follows the trusted list with no write between', async () => {
      const userId = await upsert(input());

      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'b.example');
      expect(await sut.hasIndirect([userId])).toBe(false);
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');
      expect(await sut.hasIndirect([userId])).toBe(true);
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'b.example');
      expect(await sut.hasIndirect([userId])).toBe(false);
    });

    it('is false for local users, and for no users', async () => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');
      await insertLocalUser(db, ID);

      expect(await sut.hasIndirect([ID])).toBe(false);
      expect(await sut.hasIndirect([])).toBe(false);
    });

    it('is true when one of several users is indirect', async () => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'b.example');
      await insertLocalUser(db, ID);
      const listed = await upsert(input({ remoteId: OTHER_ID }));
      const unlisted = await upsert(input({ instance: 'c.example' }));

      expect(await sut.hasIndirect([ID, listed])).toBe(false);
      expect(await sut.hasIndirect([ID, listed, unlisted])).toBe(true);
    });

    it('makes every shadow user indirect when the list is empty, and no local user', async () => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '');
      await insertLocalUser(db, ID);
      const shadow = await upsert(input({ remoteId: OTHER_ID }));

      expect(await sut.hasIndirect([shadow])).toBe(true);
      expect(await sut.hasIndirect([ID])).toBe(false);
    });
  });

  describe('delete', () => {
    let remove: (instance: string, remoteId: string) => Promise<boolean>;

    beforeEach(() => {
      remove = (instance, remoteId) => db.transaction().execute((trx) => sut.delete(trx, instance, remoteId));
    });

    it('deletes the shadow user of the instance with that remote ID', async () => {
      const userId = await upsert(input());

      await expect(remove('b.example', ID)).resolves.toBe(true);

      expect(await count(db, 'fedimmich_shadow_user')).toBe(0);
      expect(await db.selectFrom('user').where('id', '=', userId).executeTakeFirst()).toBeUndefined();
    });

    it("leaves another instance's shadow user and a local user", async () => {
      await insertLocalUser(db, OTHER_ID);
      const userId = await upsert(input());

      await expect(remove('c.example', ID)).resolves.toBe(false);
      await expect(remove('b.example', OTHER_ID)).resolves.toBe(false);
      await expect(remove('b.example', userId)).resolves.toBe(false);

      expect(await sut.get(userId)).toBeDefined();
      expect(await getUser(db, OTHER_ID)).toBeDefined();
    });
  });

  it('removes the shadow row with the user', async () => {
    const userId = await upsert(input());

    await db.deleteFrom('user').where('id', '=', userId).execute();

    expect(await sut.get(userId)).toBeUndefined();
  });
});
