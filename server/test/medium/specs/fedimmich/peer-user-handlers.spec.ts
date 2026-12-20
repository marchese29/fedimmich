import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { AssetOrder } from 'src/enum.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { NullPeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { SyncRequestSchema, UserLine } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import {
  getKyselyDB,
  insertRemoteAssetRow,
  insertShadowUser,
  newNoHoldWaker,
  upsertRemoteAlbum,
  wait,
} from 'test/utils.js';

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

/** The `user` row of the shadow user of `instance` with this remote ID. */
const getShadow = (instance: string, remoteId: string) =>
  db
    .withTables<{ fedimmich_shadow_user: { userId: string; instance: string; remoteId: string } }>()
    .selectFrom('user')
    .innerJoin('fedimmich_shadow_user as shadow', 'shadow.userId', 'user.id')
    .selectAll('user')
    .where('shadow.instance', '=', instance)
    .where('shadow.remoteId', '=', remoteId)
    .executeTakeFirst();

const setup = () => {
  const sut = new PeerUserHandlers(new ShadowUserRepository(db));

  const user = (line: Partial<UserLine> = {}) =>
    db
      .transaction()
      .execute((trx) =>
        sut.user.apply(trx, PEER, [{ id: randomUUID(), instance: PEER, name: 'Bob', deletedAt: null, ...line }]),
      );
  const userDelete = (userId: string) =>
    db.transaction().execute((trx) => sut.userDelete.apply(trx, PEER, [{ userId }]));
  const getUser = (id: string) => db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirst();

  return { user, userDelete, getUser };
};

const AVATAR = { changedAt: '2026-01-02T03:04:05.000Z', extension: 'jpg' };

describe(PeerUserHandlers.name, () => {
  describe('user', () => {
    it("ignores this instance's user", async () => {
      const { user } = setup();
      const id = randomUUID();

      await user({ id, instance: THIS });

      expect(await getShadow(THIS, id)).toBeUndefined();
    });

    it("writes the peer's user with avatar and deletedAt", async () => {
      const { user } = setup();
      const id = randomUUID();
      const deletedAt = '2026-02-03T04:05:06.000Z';

      await user({ id, avatar: AVATAR, deletedAt });

      expect(await getShadow(PEER, id)).toMatchObject({
        name: 'Bob',
        profileImagePath: `fedimmich://${PEER}/user/${id}/${Date.parse(AVATAR.changedAt)}.jpg`,
        deletedAt: new Date(deletedAt),
      });
    });

    it("leaves a trusted instance's existing user to its own directory", async () => {
      const { user } = setup();
      const id = randomUUID();
      await insertShadowUser(db, { instance: TRUSTED, remoteId: id, name: 'Carol' });

      await user({ id, instance: TRUSTED, name: 'Changed' });

      expect(await getShadow(TRUSTED, id)).toMatchObject({ name: 'Carol' });
    });

    it.each([
      ['a trusted instance with no row yet', TRUSTED, false],
      ['an untrusted instance with no row yet', UNTRUSTED, false],
      ['an untrusted instance with a row', UNTRUSTED, true],
    ])("writes another instance's user without an avatar: %s", async (_, instance, existing) => {
      const { user } = setup();
      const id = randomUUID();
      if (existing) {
        await insertShadowUser(db, { instance, remoteId: id, name: 'Old' });
      }

      await user({ id, instance, name: 'Dave', avatar: AVATAR });

      expect(await getShadow(instance, id)).toMatchObject({ name: 'Dave', profileImagePath: '' });
    });

    it("leaves a local user and another instance's user with the same ID alone", async () => {
      const { user, getUser } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: local } = await ctx.newUser();
      const other = randomUUID();
      await insertShadowUser(db, { instance: UNTRUSTED, remoteId: other, name: 'Dave' });

      await user({ id: local.id, name: 'Mallory' });
      await user({ id: other, name: 'Mallory' });

      expect(await getUser(local.id)).toMatchObject({ name: local.name });
      expect(await getShadow(UNTRUSTED, other)).toMatchObject({ name: 'Dave' });
      expect(await getShadow(PEER, local.id)).toMatchObject({ name: 'Mallory' });
      expect(await getShadow(PEER, other)).toMatchObject({ name: 'Mallory' });
    });
  });

  describe('userDelete', () => {
    it("deletes the peer's shadow user", async () => {
      const { userDelete } = setup();
      const id = randomUUID();
      await insertShadowUser(db, { instance: PEER, remoteId: id, name: 'Bob' });

      await userDelete(id);

      expect(await getShadow(PEER, id)).toBeUndefined();
    });

    it("leaves another instance's user, a local user and an unknown ID", async () => {
      const { userDelete, getUser } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: local } = await ctx.newUser();
      const other = randomUUID();
      const otherId = await insertShadowUser(db, { instance: TRUSTED, remoteId: other, name: 'Carol' });

      await userDelete(local.id);
      await userDelete(other);
      await userDelete(otherId);
      await userDelete(randomUUID());

      expect(await getUser(local.id)).toBeDefined();
      expect(await getUser(otherId)).toBeDefined();
    });

    it("marks the origin row of the owner's remote asset deleted", async () => {
      const { userDelete } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const remoteId = randomUUID();
      const owner = await insertShadowUser(db, { instance: PEER, remoteId, name: 'Bob' });
      const { asset } = await ctx.newAsset({ ownerId: owner });
      const assetRemoteId = await insertRemoteAssetRow(db, asset.id, PEER);
      const other = await insertShadowUser(db, { instance: PEER, remoteId: randomUUID(), name: 'Erin' });
      const { asset: kept } = await ctx.newAsset({ ownerId: other });
      const keptRemoteId = await insertRemoteAssetRow(db, kept.id, PEER);

      await userDelete(remoteId);

      expect(await db.selectFrom('asset').select('id').where('id', '=', asset.id).execute()).toEqual([]);
      await expect(new RemoteAssetRepository().find(db, PEER, keptRemoteId)).resolves.toBeDefined();
      const row = await db
        .withTables<{ fedimmich_remote_asset: { instance: string; remoteId: string; deletedAt: Date | null } }>()
        .selectFrom('fedimmich_remote_asset')
        .select('deletedAt')
        .where('instance', '=', PEER)
        .where('remoteId', '=', assetRemoteId)
        .executeTakeFirstOrThrow();
      expect(row.deletedAt).toBeInstanceOf(Date);
    });

    it("deletes the owner's albums and assets, and keeps another user's asset in them", async () => {
      const { userDelete } = setup();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const remoteId = randomUUID();
      const owner = await insertShadowUser(db, { instance: PEER, remoteId, name: 'Bob' });
      const remoteAlbums = new RemoteAlbumRepository();
      const albumRemoteId = randomUUID();
      const albumId = await db.transaction().execute((trx) =>
        upsertRemoteAlbum(trx, PEER, {
          remoteId: albumRemoteId,
          ownerId: owner,
          albumName: 'Trip',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
      );
      const { asset: owned } = await ctx.newAsset({ ownerId: owner });
      const { user } = await ctx.newUser();
      const { asset: kept } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAlbumAsset({ albumId, assetId: owned.id });
      await ctx.newAlbumAsset({ albumId, assetId: kept.id });

      await userDelete(remoteId);

      await expect(remoteAlbums.find(db, PEER, albumRemoteId)).resolves.toBeUndefined();
      expect(await db.selectFrom('album').select('id').where('id', '=', albumId).execute()).toEqual([]);
      expect(await db.selectFrom('asset').select('id').where('id', '=', owned.id).execute()).toEqual([]);
      expect(await db.selectFrom('asset').select('id').where('id', '=', kept.id).execute()).toEqual([{ id: kept.id }]);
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
    // The stream leaves out changes from its last millisecond.
    await wait(2);

    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', PEER);
    const response = new PassThrough();
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const { cursors } = SyncRequestSchema.parse({ cursors: [] });
    await new PeerSyncService(new PeerSyncRepository(sender), LoggingRepository.create(), newNoHoldWaker()).stream(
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
    const handlers = new PeerUserHandlers(new ShadowUserRepository(db));
    const applier = new PeerSyncApplier(db, new PeerCursorRepository(db), handlers, new NullPeerEffectRunner());
    await expect(applier.apply(PEER, Readable.from(lines))).resolves.toBe(true);

    expect(await getShadow(PEER, plain.id)).toMatchObject({ name: plain.name, profileImagePath: '' });
    expect(await getShadow(PEER, pictured.id)).toMatchObject({
      name: pictured.name,
      profileImagePath: `fedimmich://${PEER}/user/${pictured.id}/${changedAt.getTime()}.png`,
      profileChangedAt: changedAt,
    });
  });
});
