import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { SyncRequestSchema, UserLine } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const TRUSTED = 'c.example';
const UNTRUSTED = 'd.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${PEER},${TRUSTED}`);
});

const setup = () => {
  const shadowUsers = new ShadowUserRepository(db);
  const logger = LoggingRepository.create();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const sut = new PeerUserHandlers(shadowUsers, logger);

  const user = (line: Partial<UserLine> = {}) =>
    db
      .transaction()
      .execute((trx) =>
        sut.user.apply(trx, PEER, { id: randomUUID(), instance: PEER, name: 'Bob', deletedAt: null, ...line }),
      );
  const userDelete = (userId: string) => db.transaction().execute((trx) => sut.userDelete.apply(trx, PEER, { userId }));
  const getUser = (id: string) => db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirst();

  return { shadowUsers, warn, user, userDelete, getUser };
};

const AVATAR = { changedAt: '2026-01-02T03:04:05.000Z', extension: 'jpg' };

describe(PeerUserHandlers.name, () => {
  describe('user', () => {
    it("ignores this instance's user", async () => {
      const { user, getUser, warn } = setup();
      const id = randomUUID();

      await user({ id, instance: THIS });

      expect(await getUser(id)).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it("writes the peer's user with avatar and deletedAt", async () => {
      const { user, getUser, shadowUsers } = setup();
      const id = randomUUID();
      const deletedAt = '2026-02-03T04:05:06.000Z';

      await user({ id, avatar: AVATAR, deletedAt });

      expect(await shadowUsers.get(id)).toMatchObject({ instance: PEER });
      expect(await getUser(id)).toMatchObject({
        name: 'Bob',
        profileImagePath: `fedimmich://${PEER}/user/${id}/${Date.parse(AVATAR.changedAt)}.jpg`,
        deletedAt: new Date(deletedAt),
      });
    });

    it("leaves a trusted instance's existing user to its own directory", async () => {
      const { user, getUser, shadowUsers } = setup();
      const id = randomUUID();
      await shadowUsers.upsert({ instance: TRUSTED, userId: id, name: 'Carol' });

      await user({ id, instance: TRUSTED, name: 'Changed' });

      expect(await getUser(id)).toMatchObject({ name: 'Carol' });
    });

    it.each([
      ['a trusted instance with no row yet', TRUSTED, false],
      ['an untrusted instance with no row yet', UNTRUSTED, false],
      ['an untrusted instance with a row', UNTRUSTED, true],
    ])("writes another instance's user without an avatar: %s", async (_, instance, existing) => {
      const { user, getUser, shadowUsers } = setup();
      const id = randomUUID();
      if (existing) {
        await shadowUsers.upsert({ instance, userId: id, name: 'Old' });
      }

      await user({ id, instance, name: 'Dave', avatar: AVATAR });

      expect(await shadowUsers.get(id)).toMatchObject({ instance });
      expect(await getUser(id)).toMatchObject({ name: 'Dave', profileImagePath: '' });
    });

    it('refuses and logs an ID held by a local user or another instance', async () => {
      const { user, getUser, shadowUsers, warn } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: local } = await ctx.newUser();
      const other = randomUUID();
      await shadowUsers.upsert({ instance: UNTRUSTED, userId: other, name: 'Dave' });

      await user({ id: local.id, name: 'Mallory' });
      await user({ id: other, name: 'Mallory' });

      expect(await getUser(local.id)).toMatchObject({ name: local.name });
      expect(await getUser(other)).toMatchObject({ name: 'Dave' });
      expect(await shadowUsers.get(local.id)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);
    });
  });

  describe('userDelete', () => {
    it("deletes the peer's shadow user", async () => {
      const { userDelete, getUser, shadowUsers } = setup();
      const id = randomUUID();
      await shadowUsers.upsert({ instance: PEER, userId: id, name: 'Bob' });

      await userDelete(id);

      expect(await getUser(id)).toBeUndefined();
    });

    it("leaves another instance's user, a local user and an unknown ID", async () => {
      const { userDelete, getUser, shadowUsers, warn } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: local } = await ctx.newUser();
      const other = randomUUID();
      await shadowUsers.upsert({ instance: TRUSTED, userId: other, name: 'Carol' });

      await userDelete(local.id);
      await userDelete(other);
      await userDelete(randomUUID());

      expect(await getUser(local.id)).toBeDefined();
      expect(await getUser(other)).toBeDefined();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("turns a peer's directory into shadow users", async () => {
    const sender = await getKyselyDB();
    const { ctx } = newMediumService(BaseService, { database: sender, real: [], mock: [LoggingRepository] });
    const { user: plain } = await ctx.newUser();
    const { user: pictured } = await ctx.newUser();
    const changedAt = new Date('2026-01-02T03:04:05.000Z');
    await sender
      .updateTable('user')
      .set({ profileImagePath: `/data/profile/${pictured.id}/face.png`, profileChangedAt: changedAt })
      .where('id', '=', pictured.id)
      .execute();

    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', PEER);
    const response = new PassThrough();
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const { cursors } = SyncRequestSchema.parse({ cursors: [] });
    await new PeerSyncService(new PeerSyncRepository(sender), LoggingRepository.create()).stream(
      THIS,
      cursors,
      response,
    );
    const lines = Buffer.concat(chunks)
      .toString()
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => JSON.parse(text) as unknown);
    await sender.destroy();

    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
    const handlers = new PeerUserHandlers(new ShadowUserRepository(db), LoggingRepository.create());
    const applier = new PeerSyncApplier(db, new PeerCursorRepository(db), handlers);
    await expect(applier.apply(PEER, Readable.from(lines))).resolves.toBe(true);

    const { shadowUsers, getUser } = setup();
    expect(await shadowUsers.get(plain.id)).toMatchObject({ instance: PEER });
    expect(await getUser(plain.id)).toMatchObject({ name: plain.name, profileImagePath: '' });
    expect(await shadowUsers.get(pictured.id)).toMatchObject({ instance: PEER });
    expect(await getUser(pictured.id)).toMatchObject({
      name: pictured.name,
      profileImagePath: `fedimmich://${PEER}/user/${pictured.id}/${changedAt.getTime()}.png`,
      profileChangedAt: changedAt,
    });
  });
});
