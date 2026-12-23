import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { RemoteAlbumInput, RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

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
    db.transaction().execute((trx) => upsertRemoteAlbum(trx, home, value));
  const addMember = (albumId: string, userId: string, role: AlbumUserRole) =>
    db.transaction().execute((trx) => sut.addMember(trx, { id: albumId }, userId, role));
  const getAlbum = (id: string) => db.selectFrom('album').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const getMember = (albumId: string, userId: string) =>
    db
      .selectFrom('album_user')
      .selectAll()
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirstOrThrow();
  return { sut, ctx, owner, upsert, addMember, getAlbum, getMember };
};

describe(RemoteAlbumRepository.name, () => {
  describe('create', () => {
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
      await expect(sut.find(db, HOME, value.remoteId)).resolves.toMatchObject({ id: albumId, ownerId: owner.id });
    });

    it('keeps the same remote ID from two homes apart', async () => {
      const { owner, upsert } = await setup();
      const value = input(owner.id);

      const first = await upsert(value);
      const second = await upsert(value, 'c.example');

      expect(second).not.toBe(first);
    });

    it('refuses to run outside a transaction', async () => {
      await expect(new RemoteAlbumRepository().create(db, HOME, input(randomUUID()))).rejects.toThrow(
        'inside a transaction',
      );
    });
  });

  describe('update', () => {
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

    it('refuses to run outside a transaction', async () => {
      const { sut, owner, upsert } = await setup();
      const value = input(owner.id);
      await upsert(value);
      const album = (await sut.find(db, HOME, value.remoteId))!;

      await expect(sut.update(db, album, value)).rejects.toThrow('inside a transaction');
    });
  });

  describe('find', () => {
    it('returns the album with its owner, and nothing for another home or an unknown album', async () => {
      const { sut, owner, upsert } = await setup();
      const value = input(owner.id);
      const albumId = await upsert(value);

      await expect(sut.find(db, HOME, value.remoteId)).resolves.toEqual({
        id: albumId,
        ownerId: owner.id,
        albumName: 'Trip',
        description: null,
        createdAt: value.createdAt,
        albumThumbnailAssetId: null,
        isActivityEnabled: true,
        order: AssetOrder.Desc,
      });
      await expect(sut.find(db, 'c.example', value.remoteId)).resolves.toBeUndefined();
      await expect(sut.find(db, HOME, randomUUID())).resolves.toBeUndefined();
    });
  });

  describe('localIdsOf', () => {
    it('maps the remote IDs of one home to local IDs, leaving out other homes and unknown IDs', async () => {
      const { sut, owner, upsert } = await setup();
      const first = input(owner.id);
      const second = input(owner.id);
      const other = input(owner.id);
      const firstId = await upsert(first);
      const secondId = await upsert(second);
      await upsert(other, 'c.example');

      const ids = await sut.localIdsOf(db, HOME, [first.remoteId, second.remoteId, other.remoteId, randomUUID()]);

      expect(ids).toEqual(
        new Map([
          [first.remoteId, firstId],
          [second.remoteId, secondId],
        ]),
      );
      await expect(sut.localIdsOf(db, HOME, [])).resolves.toEqual(new Map());
    });
  });

  describe('addMember', () => {
    it('adds a member, changes its role, and leaves an unchanged one alone', async () => {
      const { ctx, owner, upsert, addMember, getMember } = await setup();
      const { user } = await ctx.newUser();
      const albumId = await upsert(input(owner.id));

      await expect(addMember(albumId, user.id, AlbumUserRole.Viewer)).resolves.toBe(true);
      const { updateId } = await getMember(albumId, user.id);
      await expect(addMember(albumId, user.id, AlbumUserRole.Viewer)).resolves.toBe(false);
      expect(await getMember(albumId, user.id)).toMatchObject({ role: AlbumUserRole.Viewer, updateId });

      await expect(addMember(albumId, user.id, AlbumUserRole.Editor)).resolves.toBe(false);
      expect(await getMember(albumId, user.id)).toMatchObject({ role: AlbumUserRole.Editor });
    });
  });

  describe('getLocalMemberIds', () => {
    it('returns the local members, without the shadow owner and shadow members', async () => {
      const { sut, ctx, upsert, addMember } = await setup();
      const shadowOwner = await insertShadowUser(db, { instance: HOME, name: 'Bob' });
      const shadowMember = await insertShadowUser(db, { instance: HOME, name: 'Carol' });
      const { user } = await ctx.newUser();
      const albumId = await upsert(input(shadowOwner));
      await addMember(albumId, shadowMember, AlbumUserRole.Viewer);
      await addMember(albumId, user.id, AlbumUserRole.Viewer);

      await expect(sut.getLocalMemberIds(db, albumId)).resolves.toEqual([user.id]);
    });

    it('returns nothing for an unknown album', async () => {
      const { sut } = await setup();

      await expect(sut.getLocalMemberIds(db, randomUUID())).resolves.toEqual([]);
    });
  });

  describe('addNewMembers', () => {
    it('adds only the users who are not yet members, returns them, and leaves an existing role', async () => {
      const { sut, ctx, owner, upsert, addMember, getMember } = await setup();
      const { user: member } = await ctx.newUser();
      const { user: fresh } = await ctx.newUser();
      const albumId = await upsert(input(owner.id));
      await addMember(albumId, member.id, AlbumUserRole.Viewer);

      const added = await sut.addNewMembers(db, albumId, [
        { userId: member.id, role: AlbumUserRole.Editor },
        { userId: fresh.id, role: AlbumUserRole.Editor },
      ]);

      expect(added).toEqual([fresh.id]);
      expect(await getMember(albumId, member.id)).toMatchObject({ role: AlbumUserRole.Viewer });
      expect(await getMember(albumId, fresh.id)).toMatchObject({ role: AlbumUserRole.Editor });
      await expect(sut.addNewMembers(db, albumId, [])).resolves.toEqual([]);
    });
  });
});
