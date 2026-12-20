import { Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, {
    database: defaultDatabase,
    real: [UserRepository],
    mock: [LoggingRepository],
  });
  const users = ctx.get(UserRepository);
  const before = await users.getCount();
  const { user: local } = await ctx.newUser();

  const shadowId = await insertShadowUser(defaultDatabase, { instance: 'b.example', name: 'Bob' });

  return { users, before, local, shadowId };
};

describe('user list predicates for shadow users', () => {
  it.each([true, false])('getList skips a shadow user (withDeleted: %s)', async (withDeleted) => {
    const { users, local, shadowId } = await setup();

    const list = await users.getList({ withDeleted });
    const ids = list.map(({ id }) => id);

    expect(ids).toContain(local.id);
    expect(ids).not.toContain(shadowId);
  });

  it('getUserStats skips a shadow user', async () => {
    const { users, local, shadowId } = await setup();

    const stats = await users.getUserStats();
    const ids = stats.map(({ userId }) => userId);

    expect(ids).toContain(local.id);
    expect(ids).not.toContain(shadowId);
  });

  it('getCount does not count a shadow user', async () => {
    const { users, before } = await setup();

    await expect(users.getCount()).resolves.toBe(before + 1);
  });

  it('getDeletedAfter skips a soft-deleted shadow user and selects a soft-deleted local one', async () => {
    const { users, local, shadowId } = await setup();
    const deletedAt = DateTime.now().minus({ days: 30 }).toJSDate();
    await defaultDatabase.updateTable('user').set({ deletedAt }).where('id', 'in', [local.id, shadowId]).execute();

    const deleted = await users.getDeletedAfter(DateTime.now().minus({ days: 7 }));
    const ids = deleted.map(({ id }) => id);

    expect(ids).toContain(local.id);
    expect(ids).not.toContain(shadowId);
  });

  it('get still finds a shadow user', async () => {
    const { users, shadowId } = await setup();

    await expect(users.get(shadowId, { withDeleted: false })).resolves.toMatchObject({ id: shadowId });
  });
});
