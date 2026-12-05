import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { RemoteAlbumInput, RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const HOME = 'b.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const input = (ownerId: string, overrides: Partial<RemoteAlbumInput> = {}): RemoteAlbumInput => ({
  remoteId: randomUUID(),
  ownerId,
  albumName: 'Trip',
  description: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  albumThumbnailAssetId: null,
  isActivityEnabled: true,
  order: AssetOrder.Desc,
  ...overrides,
});

const setup = async () => {
  const sut = new RemoteAlbumRepository();
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user: owner } = await ctx.newUser();
  const upsert = (value: RemoteAlbumInput, home = HOME) =>
    db.transaction().execute((trx) => sut.upsert(trx, home, value));
  const upsertMember = (albumId: string, userId: string, role: AlbumUserRole) =>
    db.transaction().execute((trx) => sut.upsertMember(trx, albumId, userId, role));
  const getAlbum = (id: string) => db.selectFrom('album').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const getMember = (albumId: string, userId: string) =>
    db
      .selectFrom('album_user')
      .selectAll()
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirstOrThrow();
  return { sut, ctx, owner, upsert, upsertMember, getAlbum, getMember };
};

describe(RemoteAlbumRepository.name, () => {
  describe('upsert', () => {
    it('creates the album under a local ID, with its home, remote ID and owner', async () => {
      const { sut, owner, upsert, getAlbum } = await setup();
      const value = input(owner.id, { description: 'Summer' });

      const albumId = await upsert(value);

      expect(albumId).not.toBe(value.remoteId);
      expect(await getAlbum(albumId)).toMatchObject({
        albumName: 'Trip',
        description: 'Summer',
        createdAt: value.createdAt,
        updatedAt: value.updatedAt,
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      });
      await expect(sut.find(db, HOME, value.remoteId)).resolves.toBe(albumId);
      await expect(sut.getOwner(db, albumId)).resolves.toBe(owner.id);
    });

    it('updates a changed album', async () => {
      const { owner, upsert, getAlbum } = await setup();
      const value = input(owner.id);
      const albumId = await upsert(value);

      await expect(upsert({ ...value, albumName: 'Holiday', order: AssetOrder.Asc })).resolves.toBe(albumId);
      expect(await getAlbum(albumId)).toMatchObject({ albumName: 'Holiday', order: AssetOrder.Asc });

      const createdAt = new Date('2025-12-31T00:00:00.000Z');
      await upsert({ ...value, albumName: 'Holiday', order: AssetOrder.Asc, createdAt });
      expect(await getAlbum(albumId)).toMatchObject({ createdAt });
    });

    it('leaves an album alone when only updatedAt differs', async () => {
      const { owner, upsert, getAlbum } = await setup();
      const value = input(owner.id);
      const albumId = await upsert(value);
      const { updateId } = await getAlbum(albumId);

      await upsert(value);
      await upsert({ ...value, updatedAt: new Date('2026-03-01T00:00:00.000Z') });

      expect(await getAlbum(albumId)).toMatchObject({ updateId, updatedAt: value.updatedAt });
    });

    it('keeps the same remote ID from two homes apart', async () => {
      const { owner, upsert } = await setup();
      const value = input(owner.id);

      const first = await upsert(value);
      const second = await upsert(value, 'c.example');

      expect(second).not.toBe(first);
    });

    it('refuses to run outside a transaction', async () => {
      await expect(new RemoteAlbumRepository().upsert(db, HOME, input(randomUUID()))).rejects.toThrow(
        'inside a transaction',
      );
    });
  });

  describe('upsertMember', () => {
    it('adds a member, changes its role, and leaves an unchanged one alone', async () => {
      const { ctx, owner, upsert, upsertMember, getMember } = await setup();
      const { user } = await ctx.newUser();
      const albumId = await upsert(input(owner.id));

      await upsertMember(albumId, user.id, AlbumUserRole.Viewer);
      const { updateId } = await getMember(albumId, user.id);
      await upsertMember(albumId, user.id, AlbumUserRole.Viewer);
      expect(await getMember(albumId, user.id)).toMatchObject({ role: AlbumUserRole.Viewer, updateId });

      await upsertMember(albumId, user.id, AlbumUserRole.Editor);
      expect(await getMember(albumId, user.id)).toMatchObject({ role: AlbumUserRole.Editor });
    });
  });

  describe('getOwner', () => {
    it('returns the owner, if there is one', async () => {
      const { sut, owner, upsert } = await setup();
      const albumId = await upsert(input(owner.id));
      await expect(sut.getOwner(db, albumId)).resolves.toBe(owner.id);

      await db.deleteFrom('album_user').where('albumId', '=', albumId).execute();

      await expect(sut.getOwner(db, albumId)).resolves.toBeUndefined();
    });
  });
});
