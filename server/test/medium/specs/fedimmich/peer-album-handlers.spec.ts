import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { AlbumLine, MemberDeleteLine, MemberLine } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const OTHER = 'c.example';
const UNTRUSTED = 'd.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${PEER},${OTHER}`);
});

const setup = async () => {
  const remoteAlbums = new RemoteAlbumRepository();
  const sut = new PeerAlbumHandlers(
    remoteAlbums,
    new RemoteAssetRepository(),
    new ShadowUserRepository(db),
    LoggingRepository.create(),
  );
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });

  // The owner of the peer's albums, as a shadow user of the peer.
  const ownerRemoteId = randomUUID();
  const owner = await insertShadowUser(db, { instance: PEER, remoteId: ownerRemoteId, name: 'Bob' });

  const albumLine = (overrides: Partial<AlbumLine> = {}): AlbumLine => ({
    id: randomUUID(),
    ownerId: ownerRemoteId,
    name: 'Trip',
    description: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    thumbnailAssetId: null,
    thumbnailAssetInstance: null,
    isActivityEnabled: true,
    order: AssetOrder.Desc,
    ...overrides,
  });

  const album = (line: AlbumLine, peer = PEER) => db.transaction().execute((trx) => sut.album.apply(trx, peer, [line]));
  const member = (line: Omit<MemberLine, 'inviterId' | 'inviterInstance'> & Partial<MemberLine>) =>
    db
      .transaction()
      .execute((trx) => sut.member.apply(trx, PEER, [{ inviterId: null, inviterInstance: null, ...line }]));
  const albumDelete = (albumId: string) =>
    db.transaction().execute((trx) => sut.albumDelete.apply(trx, PEER, [{ albumId }]));
  const memberDelete = (line: MemberDeleteLine) =>
    db.transaction().execute((trx) => sut.memberDelete.apply(trx, PEER, [line]));
  const find = async (remoteId: string, home = PEER) => {
    const album = await remoteAlbums.find(db, home, remoteId);
    return album?.id;
  };
  const getAlbum = async (remoteId: string, home = PEER) =>
    db
      .selectFrom('album')
      .selectAll()
      .where('id', '=', (await find(remoteId, home))!)
      .executeTakeFirstOrThrow();
  const getMembers = async (remoteId: string) =>
    db
      .selectFrom('album_user')
      .select(['userId', 'role', 'updateId'])
      .where('albumId', '=', (await find(remoteId))!)
      .orderBy('createId')
      .execute();

  /** A known album of the peer, owned by the peer's owner. */
  const newAlbum = async () => {
    const line = albumLine();
    await album(line);
    return { albumId: line.id };
  };

  return {
    ctx,
    owner,
    ownerRemoteId,
    albumLine,
    album,
    member,
    albumDelete,
    memberDelete,
    find,
    getAlbum,
    getMembers,
    newAlbum,
  };
};

describe(PeerAlbumHandlers.name, () => {
  describe('album', () => {
    it('creates a new album with its owner', async () => {
      const { owner, albumLine, album, getAlbum, getMembers } = await setup();
      const line = albumLine({ description: 'Summer' });

      await album(line);

      expect(await getAlbum(line.id)).toMatchObject({
        albumName: 'Trip',
        description: 'Summer',
        createdAt: new Date(line.createdAt),
        updatedAt: new Date(line.updatedAt),
        albumThumbnailAssetId: null,
      });
      expect(await getMembers(line.id)).toMatchObject([{ userId: owner, role: AlbumUserRole.Owner }]);
    });

    it('updates a changed album', async () => {
      const { albumLine, album, getAlbum } = await setup();
      const line = albumLine();
      await album(line);

      await album({ ...line, name: 'Holiday', isActivityEnabled: false });

      expect(await getAlbum(line.id)).toMatchObject({ albumName: 'Holiday', isActivityEnabled: false });
    });

    it('keeps the updateId of an unchanged album', async () => {
      const { albumLine, album, getAlbum } = await setup();
      const line = albumLine();
      await album(line);
      const { updateId } = await getAlbum(line.id);

      await album({ ...line, updatedAt: '2026-03-01T00:00:00.000Z' });

      expect(await getAlbum(line.id)).toMatchObject({ updateId });
    });

    it('asks for the album and the album list to be refreshed for a new album', async () => {
      const { albumLine, album, find } = await setup();
      const line = albumLine();

      const effects = await album(line);

      expect(effects).toEqual([{ type: 'albumChanged', albumId: await find(line.id), listChanged: true, userIds: [] }]);
    });

    it('asks for the album to be refreshed when the line changes nothing', async () => {
      const { albumLine, album, find } = await setup();
      const line = albumLine();
      await album(line);

      const effects = await album(line);

      expect(effects).toEqual([
        { type: 'albumChanged', albumId: await find(line.id), listChanged: false, userIds: [] },
      ]);
    });

    it('gives the same remote ID from two homes two albums', async () => {
      const { ownerRemoteId, albumLine, album, getAlbum } = await setup();
      await insertShadowUser(db, { instance: OTHER, remoteId: ownerRemoteId, name: 'Bob' });
      const line = albumLine();

      await album(line);
      await album({ ...line, name: 'Other' }, OTHER);

      expect(await getAlbum(line.id)).toMatchObject({ albumName: 'Trip' });
      expect(await getAlbum(line.id, OTHER)).toMatchObject({ albumName: 'Other' });
    });

    it.each([
      ['an unknown user', () => Promise.resolve(randomUUID())],
      [
        "another instance's user",
        async () => {
          const remoteId = randomUUID();
          await insertShadowUser(db, { instance: OTHER, remoteId, name: 'Carol' });
          return remoteId;
        },
      ],
    ])('skips an album whose owner is %s', async (_, newOwnerId) => {
      const { albumLine, album, find } = await setup();
      const line = albumLine({ ownerId: await newOwnerId() });

      const effects = await album(line);

      await expect(find(line.id)).resolves.toBeUndefined();
      expect(effects).toEqual([]);
    });

    it('skips a line naming another owner for a known album', async () => {
      const { owner, albumLine, album, getAlbum, getMembers } = await setup();
      const line = albumLine();
      await album(line);
      const remoteId = randomUUID();
      await insertShadowUser(db, { instance: PEER, remoteId, name: 'Mallory' });

      const effects = await album({ ...line, ownerId: remoteId, name: 'Holiday' });

      expect(effects).toEqual([]);
      expect(await getAlbum(line.id)).toMatchObject({ albumName: 'Trip' });
      expect(await getMembers(line.id)).toMatchObject([{ userId: owner, role: AlbumUserRole.Owner }]);
    });

    it('sets a local thumbnail', async () => {
      const { ctx, albumLine, album, getAlbum } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const line = albumLine({ thumbnailAssetId: asset.id, thumbnailAssetInstance: THIS });

      await album(line);

      expect(await getAlbum(line.id)).toMatchObject({ albumThumbnailAssetId: asset.id });
    });

    it('sets a remote thumbnail', async () => {
      const { ctx, albumLine, album, getAlbum } = await setup();
      const ownerId = await insertShadowUser(db, { instance: OTHER, name: 'Carol' });
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: `fedimmich://${OTHER}/${randomUUID()}/original.jpg`,
      });
      const remoteId = await insertRemoteAssetRow(db, asset.id, OTHER);
      const line = albumLine({ thumbnailAssetId: remoteId, thumbnailAssetInstance: OTHER });

      await album(line);

      expect(await getAlbum(line.id)).toMatchObject({ albumThumbnailAssetId: asset.id });
    });

    it.each([
      ['an unknown remote asset', OTHER, () => randomUUID()],
      ['an unknown local asset', THIS, () => randomUUID()],
    ])('leaves the thumbnail null for %s', async (_, instance, newAssetId) => {
      const { albumLine, album, getAlbum } = await setup();
      const line = albumLine({ thumbnailAssetId: newAssetId(), thumbnailAssetInstance: instance });

      await album(line);

      expect(await getAlbum(line.id)).toMatchObject({ albumThumbnailAssetId: null });
    });

    it('leaves the thumbnail null for a remote asset named as a local one', async () => {
      const { ctx, albumLine, album, getAlbum } = await setup();
      const ownerId = await insertShadowUser(db, { instance: OTHER, name: 'Carol' });
      const { asset } = await ctx.newAsset({
        ownerId,
        originalPath: `fedimmich://${OTHER}/${randomUUID()}/original.jpg`,
      });
      const line = albumLine({ thumbnailAssetId: asset.id, thumbnailAssetInstance: THIS });

      await album(line);

      expect(await getAlbum(line.id)).toMatchObject({ albumThumbnailAssetId: null });
    });
  });

  describe('member', () => {
    it('writes nothing for an owner line naming the current owner, and asks for the album to be refreshed', async () => {
      const { ownerRemoteId, member, find, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const before = await getMembers(albumId);

      const effects = await member({ albumId, userId: ownerRemoteId, instance: PEER, role: AlbumUserRole.Owner });

      expect(await getMembers(albumId)).toEqual(before);
      expect(effects).toEqual([
        { type: 'albumChanged', albumId: await find(albumId), listChanged: false, userIds: [] },
      ]);
    });

    it('adds a local user', async () => {
      const { ctx, member, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();

      await member({ albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor });

      expect(await getMembers(albumId)).toContainEqual(
        expect.objectContaining({ userId: user.id, role: AlbumUserRole.Editor }),
      );
    });

    it.each([
      ['a shadow user of the peer', PEER],
      ['an indirect shadow user', UNTRUSTED],
    ])('adds %s', async (_, instance) => {
      const { member, find, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const remoteId = randomUUID();
      const userId = await insertShadowUser(db, { instance, remoteId, name: 'Carol' });

      const effects = await member({ albumId, userId: remoteId, instance, role: AlbumUserRole.Viewer });

      expect(await getMembers(albumId)).toContainEqual(expect.objectContaining({ userId, role: AlbumUserRole.Viewer }));
      expect(effects).toEqual([
        { type: 'albumChanged', albumId: await find(albumId), listChanged: false, userIds: [] },
      ]);
    });

    it('passes the local ID of the inviter on the invite', async () => {
      const { ctx, member, find, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();
      const remoteId = randomUUID();
      const inviterId = await insertShadowUser(db, { instance: PEER, remoteId, name: 'Erin' });

      const effects = await member({
        albumId,
        userId: user.id,
        instance: THIS,
        role: AlbumUserRole.Viewer,
        inviterId: remoteId,
        inviterInstance: PEER,
      });

      const id = await find(albumId);
      expect(effects).toEqual([
        { type: 'albumChanged', albumId: id, listChanged: true, userIds: [] },
        { type: 'invite', albumId: id, userId: user.id, inviterId },
      ]);
    });

    it.each([
      ['has no inviter', {}],
      ['names an inviter not known here', { inviterId: randomUUID(), inviterInstance: OTHER }],
    ])('passes no inviter when the line %s', async (_, inviter) => {
      const { ctx, member, find, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();

      const effects = await member({
        albumId,
        userId: user.id,
        instance: THIS,
        role: AlbumUserRole.Viewer,
        ...inviter,
      });

      const id = await find(albumId);
      expect(effects).toEqual([
        { type: 'albumChanged', albumId: id, listChanged: true, userIds: [] },
        { type: 'invite', albumId: id, userId: user.id, inviterId: undefined },
      ]);
    });

    it('skips a member of an album not known', async () => {
      const { ctx, member } = await setup();
      const { user } = await ctx.newUser();
      const albumId = randomUUID();

      const effects = await member({ albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor });

      expect(effects).toEqual([]);
      expect(await db.selectFrom('album_user').select('albumId').where('userId', '=', user.id).execute()).toEqual([]);
    });

    it.each([
      ['an unknown local user', THIS, () => randomUUID()],
      ['an unknown remote user', OTHER, () => randomUUID()],
      [
        'a shadow user named as a local user',
        THIS,
        () => insertShadowUser(db, { instance: PEER, remoteId: randomUUID(), name: 'Eve' }),
      ],
    ])('skips %s', async (_, instance, newUserId) => {
      const { owner, member, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();

      const effects = await member({ albumId, userId: await newUserId(), instance, role: AlbumUserRole.Editor });

      expect(effects).toEqual([]);
      expect(await getMembers(albumId)).toMatchObject([{ userId: owner }]);
    });

    it.each([
      ['the peer', PEER],
      ['another instance', OTHER],
    ])('skips a second owner from %s, and a demoted owner', async (_, instance) => {
      const { owner, ownerRemoteId, member, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const remoteId = randomUUID();
      await insertShadowUser(db, { instance, remoteId, name: 'Mallory' });

      const second = await member({ albumId, userId: remoteId, instance, role: AlbumUserRole.Owner });
      const demoted = await member({ albumId, userId: ownerRemoteId, instance: PEER, role: AlbumUserRole.Editor });

      expect([second, demoted]).toEqual([[], []]);
      expect(await getMembers(albumId)).toMatchObject([{ userId: owner, role: AlbumUserRole.Owner }]);
    });

    it("changes a member's role, and keeps the updateId of an unchanged one", async () => {
      const { ctx, member, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();
      const line = { albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor };
      await member(line);
      const [, before] = await getMembers(albumId);

      await member(line);
      const [, unchanged] = await getMembers(albumId);
      await member({ ...line, role: AlbumUserRole.Viewer });
      const [, changed] = await getMembers(albumId);

      expect(unchanged).toEqual(before);
      expect(changed).toMatchObject({ userId: user.id, role: AlbumUserRole.Viewer });
      expect(changed.updateId).not.toBe(before.updateId);
    });

    it('asks for the album list again, and no invite, for a repeated line and a role change of a local user', async () => {
      const { ctx, member, find, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();
      const line = { albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor };
      await member(line);

      const repeated = await member(line);
      const roleChange = await member({ ...line, role: AlbumUserRole.Viewer });

      const expected = [{ type: 'albumChanged', albumId: await find(albumId), listChanged: true, userIds: [] }];
      expect(repeated).toEqual(expected);
      expect(roleChange).toEqual(expected);
    });
  });

  describe('albumDelete', () => {
    it('deletes a known album with its members and links, and keeps the assets', async () => {
      const { ctx, owner, member, albumDelete, find, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const localId = (await find(albumId))!;
      const { user } = await ctx.newUser();
      await member({ albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor });
      const { asset } = await ctx.newAsset({
        ownerId: owner,
        originalPath: `fedimmich://${PEER}/${randomUUID()}/original.jpg`,
      });
      const assetRemoteId = await insertRemoteAssetRow(db, asset.id, PEER);
      await ctx.newAlbumAsset({ albumId: localId, assetId: asset.id });

      const effects = await albumDelete(albumId);

      expect(effects).toEqual([{ type: 'albumDeleted', albumId: localId, userIds: [user.id] }]);
      await expect(find(albumId)).resolves.toBeUndefined();
      expect(await db.selectFrom('album').select('id').where('id', '=', localId).execute()).toEqual([]);
      expect(await db.selectFrom('album_user').select('userId').where('albumId', '=', localId).execute()).toEqual([]);
      expect(await db.selectFrom('album_asset').select('assetId').where('albumId', '=', localId).execute()).toEqual([]);
      await expect(new RemoteAssetRepository().find(db, PEER, assetRemoteId)).resolves.toMatchObject({
        assetId: asset.id,
      });
    });

    it('skips an album of another home, and an unknown album', async () => {
      const { ownerRemoteId, albumLine, album, albumDelete, find } = await setup();
      await insertShadowUser(db, { instance: OTHER, remoteId: ownerRemoteId, name: 'Bob' });
      const line = albumLine();
      await album(line, OTHER);

      const otherHome = await albumDelete(line.id);
      const unknown = await albumDelete(randomUUID());

      expect([otherHome, unknown]).toEqual([[], []]);
      await expect(find(line.id, OTHER)).resolves.toBeDefined();
    });
  });

  describe('memberDelete', () => {
    it('removes a local member and a shadow member, and keeps the album', async () => {
      const { ctx, owner, member, memberDelete, find, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();
      await member({ albumId, userId: user.id, instance: THIS, role: AlbumUserRole.Editor });
      const remoteId = randomUUID();
      await insertShadowUser(db, { instance: OTHER, remoteId, name: 'Carol' });
      await member({ albumId, userId: remoteId, instance: OTHER, role: AlbumUserRole.Viewer });

      const shadow = await memberDelete({ albumId, userId: remoteId, instance: OTHER });
      const local = await memberDelete({ albumId, userId: user.id, instance: THIS });

      expect(await getMembers(albumId)).toMatchObject([{ userId: owner, role: AlbumUserRole.Owner }]);
      const id = await find(albumId);
      expect(id).toBeDefined();
      expect(shadow).toEqual([{ type: 'albumChanged', albumId: id, listChanged: false, userIds: [] }]);
      expect(local).toEqual([{ type: 'albumChanged', albumId: id, listChanged: true, userIds: [user.id] }]);
    });

    it('carries a local user who is no longer a member', async () => {
      const { ctx, memberDelete, find, newAlbum } = await setup();
      const { albumId } = await newAlbum();
      const { user } = await ctx.newUser();

      const effects = await memberDelete({ albumId, userId: user.id, instance: THIS });

      expect(effects).toEqual([
        { type: 'albumChanged', albumId: await find(albumId), listChanged: true, userIds: [user.id] },
      ]);
    });

    it('skips the owner', async () => {
      const { owner, ownerRemoteId, memberDelete, find, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();

      const effects = await memberDelete({ albumId, userId: ownerRemoteId, instance: PEER });

      expect(effects).toEqual([]);
      expect(await getMembers(albumId)).toMatchObject([{ userId: owner, role: AlbumUserRole.Owner }]);
      await expect(find(albumId)).resolves.toBeDefined();
    });

    it('skips a member of an album of another home', async () => {
      const { ctx, ownerRemoteId, albumLine, album, memberDelete } = await setup();
      await insertShadowUser(db, { instance: OTHER, remoteId: ownerRemoteId, name: 'Bob' });
      const line = albumLine();
      await album(line, OTHER);
      const localId = (await new RemoteAlbumRepository().find(db, OTHER, line.id))!.id;
      const { user } = await ctx.newUser();
      await ctx.newAlbumUser({ albumId: localId, userId: user.id });

      const effects = await memberDelete({ albumId: line.id, userId: user.id, instance: THIS });

      expect(effects).toEqual([]);
      expect(
        await db.selectFrom('album_user').select('userId').where('albumId', '=', localId).execute(),
      ).toContainEqual({ userId: user.id });
    });

    it('skips a user not known', async () => {
      const { owner, memberDelete, getMembers, newAlbum } = await setup();
      const { albumId } = await newAlbum();

      const effects = await memberDelete({ albumId, userId: randomUUID(), instance: OTHER });

      expect(effects).toEqual([]);
      expect(await getMembers(albumId)).toMatchObject([{ userId: owner }]);
    });
  });
});
