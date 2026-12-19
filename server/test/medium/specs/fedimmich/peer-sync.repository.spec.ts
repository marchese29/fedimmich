import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetType, AssetVisibility } from 'src/enum.js';
import { assetLinesOf, mapAsset } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser, wait } from 'test/utils.js';

const MAX_ID = 'ffffffff-ffff-7fff-bfff-ffffffffffff';

let defaultDatabase: Kysely<DB>;
let instances = 0;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
});

const collect = <T>(rows: AsyncIterable<T>): Promise<T[]> => Array.fromAsync(rows);

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: defaultDatabase, real: [], mock: [LoggingRepository] });
  const sut = new PeerSyncRepository(defaultDatabase);
  const db = defaultDatabase;
  const n = ++instances;
  const peer = `p${n}.example`;
  const other = `c${n}.example`;

  const newShadowUser = (instance = peer) => insertShadowUser(db, { instance, name: randomUUID() });

  const nowId = async () => {
    await wait(2);
    return sut.getNowId();
  };

  /** An album with a local owner and one of the peer's users as a member. */
  const newScopeAlbum = async (member?: string) => {
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const peerUser = member ?? (await newShadowUser());
    await ctx.newAlbumUser({ albumId: album.id, userId: peerUser });
    return { album, owner, peerUser };
  };

  const removeMember = (albumId: string, userId: string) =>
    db.deleteFrom('album_user').where('albumId', '=', albumId).where('userId', '=', userId).execute();

  const removeLink = (albumId: string, assetId: string) =>
    db.deleteFrom('album_asset').where('albumId', '=', albumId).where('assetId', '=', assetId).execute();

  const linkId = async (albumId: string, assetId: string) => {
    const row = await db
      .selectFrom('album_asset')
      .select('updateId')
      .where('albumId', '=', albumId)
      .where('assetId', '=', assetId)
      .executeTakeFirstOrThrow();
    return row.updateId;
  };

  const createId = async (albumId: string, userId: string) => {
    const row = await db
      .selectFrom('album_user')
      .select('createId')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirstOrThrow();
    return row.createId;
  };

  return {
    ctx,
    sut,
    db,
    peer,
    other,
    newShadowUser,
    nowId,
    newScopeAlbum,
    removeMember,
    removeLink,
    linkId,
    createId,
  };
};

describe(PeerSyncRepository.name, () => {
  describe('scope', () => {
    it('holds only albums with a local owner and a member from the peer before nowId', async () => {
      const { ctx, sut, peer, other, newShadowUser, nowId, newScopeAlbum, removeMember, removeLink } = setup();

      const build = async (owner: string, member?: string) => {
        const { album } = await ctx.newAlbum({ ownerId: owner });
        const { asset } = await ctx.newAsset({ ownerId: owner });
        const { asset: gone } = await ctx.newAsset({ ownerId: owner });
        await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
        await ctx.newAlbumAsset({ albumId: album.id, assetId: gone.id });
        await removeLink(album.id, gone.id);
        const { user: left } = await ctx.newUser();
        await ctx.newAlbumUser({ albumId: album.id, userId: left.id });
        await removeMember(album.id, left.id);
        if (member) {
          await ctx.newAlbumUser({ albumId: album.id, userId: member });
        }
        return album.id;
      };

      const { user: local } = await ctx.newUser();
      const { user: localMember } = await ctx.newUser();
      const peerUser = await newShadowUser();
      const included = await build(local.id, peerUser);
      const noPeerMember = await build(local.id, localMember.id);
      const shadowOwner = await build(await newShadowUser(other), peerUser);
      const lateJoin = await build(local.id);
      const now = await nowId();
      await ctx.newAlbumUser({ albumId: lateJoin, userId: peerUser });
      const { album: unrelated } = await newScopeAlbum();

      const range = { nowId: now };
      const albumIds = async (rows: AsyncIterable<{ albumId: string }>) => {
        const all = await collect(rows);
        return all.map((r) => r.albumId);
      };
      const joined = await sut.album.getJoined(peer, now);
      const albums = await collect(sut.album.getUpserts(peer, range));
      const found = {
        'album.getJoined': joined.map((r) => r.albumId),
        'album.getUpserts': albums.map((r) => r.id),
        'member.getUpserts': await albumIds(sut.member.getUpserts(peer, range)),
        'member.getDeletes': await albumIds(sut.member.getDeletes(peer, range)),
        'link.getUpserts': await albumIds(sut.link.getUpserts(peer, range)),
        'link.getDeletes': await albumIds(sut.link.getDeletes(peer, range)),
        'asset.getCreates': await albumIds(sut.asset.getCreates(peer, range)),
      };

      for (const [method, ids] of Object.entries(found)) {
        expect(ids, method).toContain(included);
        for (const excluded of [noPeerMember, shadowOwner, lateJoin, unrelated.id]) {
          expect(ids, method).not.toContain(excluded);
        }
      }

      const updates = await collect(sut.asset.getUpdates(peer, range, now));
      const includedAssets = await ctx.database
        .selectFrom('album_asset')
        .select('assetId')
        .where('albumId', '=', included)
        .execute();
      expect(updates.map((r) => r.id)).toEqual(includedAssets.map((r) => r.assetId));
    });
  });

  describe('album.inScope', () => {
    it('holds an album with a local owner and a member from the peer, joined just now', async () => {
      const { ctx, sut, peer, other, newShadowUser, newScopeAlbum } = setup();
      const { album } = await newScopeAlbum();
      const { album: otherPeer } = await newScopeAlbum(await newShadowUser(other));
      const { album: shadowOwned } = await ctx.newAlbum({ ownerId: await newShadowUser(other) });
      await ctx.newAlbumUser({ albumId: shadowOwned.id, userId: await newShadowUser() });

      await expect(sut.album.inScope(peer, album.id)).resolves.toBe(true);
      await expect(sut.album.inScope(peer, otherPeer.id)).resolves.toBe(false);
      await expect(sut.album.inScope(peer, shadowOwned.id)).resolves.toBe(false);
      await expect(sut.album.inScope(peer, randomUUID())).resolves.toBe(false);
    });
  });

  describe('album.getJoined', () => {
    it('takes the first join from the peer, orders by it, and starts at fromJoinId inclusive', async () => {
      const { ctx, sut, peer, newShadowUser, nowId, newScopeAlbum, createId } = setup();
      const first = await newScopeAlbum();
      const second = await newShadowUser();
      await ctx.newAlbumUser({ albumId: first.album.id, userId: second });
      await wait(2);
      const later = await newScopeAlbum(second);
      const now = await nowId();

      const firstJoin = await createId(first.album.id, first.peerUser);
      const laterJoin = await createId(later.album.id, second);

      await expect(sut.album.getJoined(peer, now)).resolves.toEqual([
        { albumId: first.album.id, joinId: firstJoin },
        { albumId: later.album.id, joinId: laterJoin },
      ]);
      await expect(sut.album.getJoined(peer, now, laterJoin)).resolves.toEqual([
        { albumId: later.album.id, joinId: laterJoin },
      ]);
    });
  });

  describe('bounds', () => {
    it('treats after and nowId as exclusive on a range', async () => {
      const { ctx, sut, peer, nowId, newScopeAlbum, linkId } = setup();
      const { album, owner } = await newScopeAlbum();
      const assets = [];
      for (let i = 0; i < 3; i++) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id });
        assets.push(asset.id);
      }
      await ctx.newAlbumAsset({ albumId: album.id, assetId: assets[0] });
      await wait(2);
      await ctx.newAlbumAsset({ albumId: album.id, assetId: assets[1] });
      const now = await nowId();
      await ctx.newAlbumAsset({ albumId: album.id, assetId: assets[2] });

      const after = await linkId(album.id, assets[0]);
      const rows = await collect(sut.link.getUpserts(peer, { nowId: now, after }));
      expect(rows.map((r) => r.assetId)).toEqual([assets[1]]);
    });

    it('treats after and nowId as exclusive, and upTo as inclusive, on a backfill', async () => {
      const { ctx, sut, nowId, newScopeAlbum, linkId } = setup();
      const { album, owner } = await newScopeAlbum();
      const assets = [];
      for (let i = 0; i < 4; i++) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id });
        assets.push(asset.id);
      }
      for (const assetId of assets.slice(0, 3)) {
        // Two v7 ids from the same millisecond sort at random.
        await wait(2);
        await ctx.newAlbumAsset({ albumId: album.id, assetId });
      }
      const now = await nowId();
      await ctx.newAlbumAsset({ albumId: album.id, assetId: assets[3] });

      const ids = async (options: { upTo: string; after?: string }) => {
        const rows = await collect(sut.link.getBackfill({ nowId: now, albumId: album.id, ...options }));
        return rows.map((r) => r.assetId);
      };

      const upTo = await linkId(album.id, assets[1]);
      await expect(ids({ upTo })).resolves.toEqual(assets.slice(0, 2));
      await expect(ids({ upTo, after: await linkId(album.id, assets[0]) })).resolves.toEqual([assets[1]]);
      await expect(ids({ upTo: MAX_ID })).resolves.toEqual(assets.slice(0, 3));
    });
  });

  describe('user.getUpserts', () => {
    it('returns local users and co-members, not unrelated shadow users or the peer’s own', async () => {
      const { ctx, sut, peer, other, newShadowUser, nowId, newScopeAlbum } = setup();
      const { album, owner, peerUser } = await newScopeAlbum();
      const byMembership = await newShadowUser(other);
      await ctx.newAlbumUser({ albumId: album.id, userId: byMembership });
      const byAsset = await newShadowUser(other);
      const { asset } = await ctx.newAsset({ ownerId: byAsset });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const unrelated = await newShadowUser(other);
      const now = await nowId();

      const rows = await collect(sut.user.getUpserts(peer, { nowId: now }));
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get(owner.id)).toMatchObject({ instance: null, remoteId: null });
      const shadow = await new ShadowUserRepository(defaultDatabase).get(byMembership);
      expect(byId.get(byMembership)).toMatchObject({ instance: other, remoteId: shadow!.remoteId });
      expect(byId.get(byAsset)?.instance).toBe(other);
      expect(byId.has(unrelated)).toBe(false);
      expect(byId.has(peerUser)).toBe(false);
    });
  });

  describe('assets', () => {
    it('returns files, EXIF, edits, the video half and the owner', async () => {
      const { ctx, sut, peer, other, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset: video } = await ctx.newAsset({
        ownerId: owner.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const { asset: still } = await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: video.id });
      await ctx.newAssetFile({ assetId: still.id, type: AssetFileType.Preview, path: '/data/preview.jpg' });
      await ctx.newExif({ assetId: still.id, make: 'Canon' });
      await ctx.newEdits(still.id, {
        edits: [
          { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
          { action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 10, height: 10 } },
        ],
      });
      const coMemberRemoteId = randomUUID();
      const coMember = await insertShadowUser(defaultDatabase, {
        instance: other,
        remoteId: coMemberRemoteId,
        name: 'Carol',
      });
      const { asset: foreign } = await ctx.newAsset({ ownerId: coMember });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: still.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: foreign.id });
      const now = await nowId();

      const creates = await collect(sut.asset.getCreates(peer, { nowId: now }));
      const backfill = await collect(sut.asset.getBackfill({ nowId: now, albumId: album.id, upTo: MAX_ID }));

      for (const rows of [creates, backfill]) {
        const byId = new Map(rows.map((row) => [row.id, row]));
        const row = byId.get(still.id)!;
        expect(row.files).toEqual([
          {
            type: 'preview',
            isEdited: false,
            isProgressive: false,
            isTransparent: false,
            path: '/data/preview.jpg',
            updatedAt: expect.any(String),
          },
        ]);
        expect(row.exif).toEqual(expect.objectContaining({ make: 'Canon' }));
        expect(row.exif).not.toHaveProperty('assetId');
        expect(row.edits.map((edit) => edit.action)).toEqual([AssetEditAction.Rotate, AssetEditAction.Crop]);
        expect(row.livePhotoVideo).toEqual(expect.objectContaining({ id: video.id, type: AssetType.Video }));
        expect(row.ownerInstance).toBeNull();
        expect(row.ownerName).toBe(owner.name);
        expect(row.checksum).toBe(Buffer.from(still.checksum as Buffer).toString('base64'));

        const foreignRow = byId.get(foreign.id)!;
        expect(foreignRow.exif).toBeNull();
        expect(foreignRow.livePhotoVideo).toBeNull();
        expect(foreignRow.ownerInstance).toBe(other);
        expect(foreignRow.ownerRemoteId).toBe(coMemberRemoteId);
      }

      const line = mapAsset(creates.find((row) => row.id === still.id)!);
      expect(line?.livePhotoVideoId).toBe(video.id);
      expect(line?.exif?.make).toBe('Canon');
    });

    it('returns the assets among the IDs with their video halves, and where a remote one came from', async () => {
      const { ctx, sut, other } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const { asset: video } = await ctx.newAsset({
        ownerId: owner.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const { asset: still } = await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: video.id });
      const { asset: plain } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: notOwned } = await ctx.newAsset({ ownerId: stranger.id });
      const remotePath = () => `fedimmich://${other}/${randomUUID()}/original.jpg`;
      const { asset: remote } = await ctx.newAsset({ ownerId: stranger.id, originalPath: remotePath() });
      const remoteId = await insertRemoteAssetRow(defaultDatabase, remote.id, other);
      const { asset: noOrigin } = await ctx.newAsset({ ownerId: owner.id, originalPath: remotePath() });
      const ids = [still.id, plain.id, notOwned.id, remote.id, noOrigin.id, randomUUID()];

      const rows = await sut.asset.getByIds(ids);

      expect(rows.map((row) => row.id).sort()).toEqual([still.id, plain.id, notOwned.id, remote.id].sort());
      expect(rows.find((row) => row.id === remote.id)).toMatchObject({ remoteId, remoteInstance: other });
      expect(rows.find((row) => row.id === plain.id)).toMatchObject({ remoteId: null, remoteInstance: null });
      expect(rows.find((row) => row.id === still.id)?.livePhotoVideo).toEqual(
        expect.objectContaining({ id: video.id }),
      );
      expect(rows.find((row) => row.id === plain.id)?.livePhotoVideo).toBeNull();
      expect(assetLinesOf(rows.find((row) => row.id === still.id)!).map((line) => line.id)).toEqual([
        video.id,
        still.id,
      ]);
      await expect(sut.asset.getByIds([])).resolves.toEqual([]);
    });

    it('names a file upserted again at the same path differently', async () => {
      const { ctx, sut, peer, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const preview = { assetId: asset.id, type: AssetFileType.Preview, path: '/data/preview.jpg' };
      const previewPath = async () => {
        const rows = await collect(sut.asset.getCreates(peer, { nowId: await nowId() }));
        const row = rows.find(({ id }) => id === asset.id)!;
        return mapAsset(row)!.files[0].path;
      };

      await ctx.newAssetFile(preview);
      const before = await previewPath();
      await wait(2);
      await ctx.newAssetFile(preview);

      expect(before).toMatch(new RegExp(String.raw`/preview-\d+\.jpg$`));
      expect(await previewPath()).not.toBe(before);
    });
  });

  describe('asset.getUpdates', () => {
    it('moves changeId on every part of an asset', async () => {
      const { ctx, sut, db, peer, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      let after = await nowId();

      const changes: Array<[string, () => Promise<unknown>]> = [
        ['asset', () => db.updateTable('asset').set({ width: 5 }).where('id', '=', asset.id).execute()],
        ['exif', () => ctx.newExif({ assetId: asset.id, make: 'Nikon' })],
        ['file', () => ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: '/t.webp' })],
        [
          'edit',
          () => ctx.newEdits(asset.id, { edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }] }),
        ],
        ['edit delete', () => ctx.newEdits(asset.id, { edits: [] })],
      ];

      for (const [name, change] of changes) {
        const before = await nowId();
        await expect(collect(sut.asset.getUpdates(peer, { nowId: before, after }, before)), name).resolves.toEqual([]);
        await change();
        const now = await nowId();
        const rows = await collect(sut.asset.getUpdates(peer, { nowId: now, after }, now));
        expect(
          rows.map((row) => row.id),
          name,
        ).toEqual([asset.id]);
        after = rows[0].changeId;
      }
    });

    it('returns a video half on its own change', async () => {
      const { ctx, sut, db, peer, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset: video } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Hidden });
      const { asset: still } = await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: video.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: still.id });
      const after = await nowId();
      await db.updateTable('asset').set({ width: 5 }).where('id', '=', video.id).execute();
      const now = await nowId();

      const rows = await collect(sut.asset.getUpdates(peer, { nowId: now, after }, now));
      expect(rows.map((row) => row.id)).toEqual([video.id]);
    });

    it('returns an asset in two scope albums once', async () => {
      const { ctx, sut, peer, nowId, newScopeAlbum } = setup();
      const first = await newScopeAlbum();
      const second = await newScopeAlbum(first.peerUser);
      const { asset } = await ctx.newAsset({ ownerId: first.owner.id });
      await ctx.newAlbumAsset({ albumId: first.album.id, assetId: asset.id });
      await ctx.newAlbumAsset({ albumId: second.album.id, assetId: asset.id });
      const now = await nowId();

      const rows = await collect(sut.asset.getUpdates(peer, { nowId: now }, now));
      expect(rows.map((row) => row.id)).toEqual([asset.id]);
    });

    it('hides an asset whose link is newer than linkUpTo', async () => {
      const { ctx, sut, peer, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      const linkUpTo = await nowId();
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const now = await nowId();

      await expect(collect(sut.asset.getUpdates(peer, { nowId: now }, linkUpTo))).resolves.toEqual([]);
      await expect(collect(sut.asset.getUpdates(peer, { nowId: now }, now))).resolves.toHaveLength(1);
    });

    it('holds back an asset until every part is older than nowId', async () => {
      const { ctx, sut, db, peer, nowId, newScopeAlbum } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const after = await nowId();
      await db.updateTable('asset').set({ width: 5 }).where('id', '=', asset.id).execute();
      const mid = await nowId();
      await ctx.newExif({ assetId: asset.id, make: 'Nikon' });
      const now = await nowId();

      await expect(collect(sut.asset.getUpdates(peer, { nowId: mid, after }, mid))).resolves.toEqual([]);
      const rows = await collect(sut.asset.getUpdates(peer, { nowId: now, after }, now));
      expect(rows.map((row) => row.id)).toEqual([asset.id]);
    });
  });

  describe('deletes', () => {
    it('returns albums the peer left or that were deleted, not one the peer is still in', async () => {
      const { ctx, sut, db, peer, newShadowUser, nowId, newScopeAlbum, removeMember } = setup();
      const left = await newScopeAlbum();
      const deleted = await newScopeAlbum();
      const stayed = await newScopeAlbum();
      await ctx.newAlbumUser({ albumId: stayed.album.id, userId: await newShadowUser() });
      const after = await nowId();

      await removeMember(left.album.id, left.peerUser);
      await db.deleteFrom('album').where('id', '=', deleted.album.id).execute();
      await removeMember(stayed.album.id, stayed.peerUser);
      const now = await nowId();

      const rows = await collect(sut.album.getDeletes(peer, { nowId: now, after }));
      expect(rows.map((row) => row.albumId).toSorted()).toEqual([left.album.id, deleted.album.id].toSorted());
    });

    it('returns removed members, links and users', async () => {
      const { ctx, sut, db, peer, other, newShadowUser, nowId, newScopeAlbum, removeMember, removeLink } = setup();
      const { album, owner } = await newScopeAlbum();
      const { user } = await ctx.newUser();
      await ctx.newAlbumUser({ albumId: album.id, userId: user.id });
      const shadow = await newShadowUser(other);
      await ctx.newAlbumUser({ albumId: album.id, userId: shadow });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const { asset: remote } = await ctx.newAsset({ ownerId: shadow });
      const remoteId = await insertRemoteAssetRow(db, remote.id, other);
      await ctx.newAlbumAsset({ albumId: album.id, assetId: remote.id });
      const { user: doomed } = await ctx.newUser();
      const after = await nowId();

      await removeMember(album.id, user.id);
      await removeMember(album.id, shadow);
      await removeLink(album.id, asset.id);
      await removeLink(album.id, remote.id);
      await ctx.database.deleteFrom('user').where('id', '=', doomed.id).execute();
      const now = await nowId();
      const range = { nowId: now, after };
      const shadowRow = await new ShadowUserRepository(db).get(shadow);

      const members = await collect(sut.member.getDeletes(peer, range));
      expect(members).toHaveLength(2);
      expect(members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ albumId: album.id, userId: user.id, instance: null, remoteId: null }),
          expect.objectContaining({
            albumId: album.id,
            userId: shadow,
            instance: other,
            remoteId: shadowRow!.remoteId,
          }),
        ]),
      );
      const links = await collect(sut.link.getDeletes(peer, range));
      expect(links).toHaveLength(2);
      expect(links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ albumId: album.id, assetId: asset.id, instance: null, remoteId: null }),
          expect.objectContaining({ albumId: album.id, assetId: remote.id, instance: other, remoteId }),
        ]),
      );
      const userDeletes = await collect(sut.user.getDeletes(range));
      expect(userDeletes.map((row) => row.userId)).toContain(doomed.id);
    });
  });
});
