import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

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

  const shadowId = randomUUID();
  await new ShadowUserRepository(defaultDatabase).upsert({
    instance: 'b.example',
    userId: shadowId,
    handle: `bob-${shadowId}@b.example`,
    name: 'Bob',
  });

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

  it('get still finds a shadow user', async () => {
    const { users, shadowId } = await setup();

    await expect(users.get(shadowId, { withDeleted: false })).resolves.toMatchObject({ id: shadowId });
  });
});
