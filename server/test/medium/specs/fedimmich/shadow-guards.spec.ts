import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PersonUserRole } from 'src/dtos/person.dto.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonUserRepository } from 'src/repositories/person-user.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { PersonService } from 'src/services/person.service.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

beforeAll(async () => {
  database = await getKyselyDB();
});

const newShadowUser = async () => {
  const userId = randomUUID();
  await new ShadowUserRepository(database).upsert({
    instance: 'b.example',
    userId,
    handle: `user-${userId}@b.example`,
    name: userId,
  });
  return userId;
};

describe('shadow user guards', () => {
  it('refuses sharing a person with a shadow user', async () => {
    const { sut, ctx } = newMediumService(PersonService, {
      database,
      real: [
        AccessRepository,
        ClusterGroupRepository,
        PersonRepository,
        PersonUserRepository,
        ShadowUserRepository,
        UserRepository,
      ],
      mock: [LoggingRepository],
    });
    const { user: owner } = await ctx.newUser();
    const { person } = await ctx.newPerson({ ownerId: owner.id });
    const shadowId = await newShadowUser();

    await expect(
      sut.upsertPeopleUsers(factory.auth({ user: owner }), {
        personIds: [person.personGroupId],
        sharedWithIds: [shadowId],
        role: PersonUserRole.Read,
      }),
    ).rejects.toThrow('All users must be in the same cluster group');
  });

  it('refuses an admin setting a password', async () => {
    const { sut, ctx } = newMediumService(UserAdminService, {
      database,
      real: [ShadowUserRepository, UserRepository],
      mock: [CryptoRepository, LoggingRepository],
    });
    const { user: admin } = await ctx.newUser({ isAdmin: true });
    const shadowId = await newShadowUser();

    await expect(sut.update(factory.auth({ user: admin }), shadowId, { password: 'password' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const row = await database
      .selectFrom('user')
      .select('password')
      .where('id', '=', shadowId)
      .executeTakeFirstOrThrow();
    expect(row.password).toBeNull();
  });
});
