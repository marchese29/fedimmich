import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { AssetFileType, AssetType, AssetVisibility } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { Tables } from 'src/fedimmich/peer-sync-base.js';
import { PeerSyncLine, SyncRequestSchema, parseAck, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser, newNoHoldWaker, wait } from 'test/utils.js';

const DAY = 24 * 60 * 60 * 1000;

let defaultDatabase: Kysely<DB>;
let instances = 0;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
});

/** A v7 UUID for a time. */
const idAt = (time: number) => {
  const hex = time.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
};

const STAGES: Record<string, number> = {
  user: 0,
  userDelete: 0,
  asset: 1,
  assetBackfill: 1,
  assetUpdate: 1,
  assetCreate: 1,
  assetDelete: 1,
  album: 2,
  albumDelete: 2,
  memberBackfill: 3,
  member: 3,
  memberDelete: 3,
  linkBackfill: 4,
  link: 4,
  linkDelete: 4,
  complete: 5,
};

const ackType = (line: PeerSyncLine) => line.ack?.split('|', 1)[0];

/** The latest ack of each type, as cursors for the next pull. */
const cursorsOf = (lines: PeerSyncLine[]) => {
  const latest = new Map<string, string>();
  for (const line of lines) {
    if (line.ack) {
      latest.set(ackType(line)!, line.ack);
    }
  }
  return latest;
};

const withCursor = (latest: Map<string, string>, ack: string) => {
  const next = new Map(latest);
  next.set(ack.split('|', 1)[0], ack);
  return next;
};

const ofType = <T extends PeerSyncLine['type']>(lines: PeerSyncLine[], type: T) =>
  lines.filter((line): line is Extract<PeerSyncLine, { type: T }> => line.type === type);

const assetLines = (lines: PeerSyncLine[], id: string) => ofType(lines, 'asset').filter((line) => line.data.id === id);

const deletes = (lines: PeerSyncLine[]) => ofType(lines, 'assetDelete').map((line) => line.data.assetId);

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: defaultDatabase, real: [], mock: [LoggingRepository] });
  const db = defaultDatabase;
  const repository = new PeerSyncRepository(db);
  const sut = new PeerSyncService(repository, LoggingRepository.create(), newNoHoldWaker());
  const n = ++instances;
  const peer = `p${n}.sync.example`;
  const other = `c${n}.sync.example`;

  const newShadowUser = (instance = peer) => insertShadowUser(db, { instance, name: randomUUID() });

  const newScopeAlbum = async (member?: string) => {
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const peerUser = member ?? (await newShadowUser());
    await ctx.newAlbumUser({ albumId: album.id, userId: peerUser });
    return { album, owner, peerUser };
  };

  const link = async (albumId: string, assetId: string) => {
    // Two v7 ids from the same millisecond sort at random.
    await wait(2);
    await ctx.newAlbumAsset({ albumId, assetId });
  };

  const pull = async (cursors: Iterable<string> = []) => {
    await wait(2);
    const response = new PassThrough();
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await sut.stream(peer, SyncRequestSchema.parse({ cursors: [...cursors] }).cursors, response);
    return Buffer.concat(chunks)
      .toString()
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => JSON.parse(text) as PeerSyncLine);
  };

  return { ctx, db, sut, peer, other, newScopeAlbum, link, pull };
};

/** An album on this instance whose home is `home`. */
const newHomedAlbum = async (ctx: ReturnType<typeof setup>['ctx'], db: Kysely<DB>, home: string) => {
  const { user: owner } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: owner.id });
  await db
    .withTables<Pick<Tables, 'fedimmich_remote_album'>>()
    .insertInto('fedimmich_remote_album')
    .values({ albumId: album.id, home, remoteId: randomUUID() })
    .execute();
  return album;
};

/** The member line of the album's member named by their ID on this instance, or by the instance they are of. */
const memberLine = (lines: PeerSyncLine[], albumId: string, userIdOrInstance: string) =>
  ofType(lines, 'member').find(
    (line) =>
      line.data.albumId === albumId &&
      (line.data.userId === userIdOrInstance || line.data.instance === userIdOrInstance),
  )?.data;

const recordInviter = (db: Kysely<DB>, row: { albumId: string; userId: string; inviterId: string }) =>
  db.withTables<Pick<Tables, 'fedimmich_album_inviter'>>().insertInto('fedimmich_album_inviter').values(row).execute();

describe(PeerSyncService.name, () => {
  describe('first pull and resume', () => {
    it('sends the stages in order, a video half before its still, and ends with complete', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset: video } = await ctx.newAsset({
        ownerId: owner.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const { asset: still } = await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: video.id });
      const { asset: plain } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, still.id);
      await link(album.id, plain.id);

      const lines = await pull();

      const stages = lines.map((line) => STAGES[ackType(line) ?? line.type]);
      expect(stages).toEqual(stages.toSorted((a, b) => a - b));
      expect(lines.at(-1)).toEqual({ type: 'complete', data: {}, ack: expect.stringMatching(/^complete\|/) });
      for (const line of lines) {
        if (line.ack) {
          expect(() => parseAck(line.ack!)).not.toThrow();
        }
      }

      const videoAt = lines.findIndex((line) => line.type === 'asset' && line.data.id === video.id);
      expect(lines[videoAt].ack).toBeUndefined();
      expect(lines[videoAt + 1]).toMatchObject({ type: 'asset', data: { id: still.id }, ack: /^assetCreate\|/ });

      const backfill = lines.filter((line) => ackType(line)?.endsWith('Backfill'));
      expect(backfill.map((line) => line.type)).toEqual(['ack', 'ack', 'ack']);
      expect(backfill.every((line) => parseAck(line.ack!).extraId === 'complete')).toBe(true);

      expect(ofType(lines, 'album').map((line) => line.data.id)).toEqual([album.id]);
      expect(ofType(lines, 'link').map((line) => line.data.assetId)).toEqual([still.id, plain.id]);
      expect(ofType(lines, 'user').map((line) => line.data.id)).toContain(owner.id);
    });

    it('sends only complete when given the latest acks', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, asset.id);

      const first = await pull();
      const second = await pull(cursorsOf(first).values());

      expect(second).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
    });

    it('sends only complete on the second pull when the only album is empty', async () => {
      const { newScopeAlbum, pull } = setup();
      await newScopeAlbum();

      const first = await pull();
      const second = await pull(cursorsOf(first).values());

      expect(second).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
    });

    it('sends the lines of a type after the given ack', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const assets = [];
      for (let i = 0; i < 3; i++) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id });
        await link(album.id, asset.id);
        assets.push(asset.id);
      }

      const first = await pull();
      const links = ofType(first, 'link');
      const second = await pull(withCursor(cursorsOf(first), links[0].ack!).values());

      expect(second.slice(0, -1)).toEqual(links.slice(1));
      expect(second.at(-1)?.type).toBe('complete');
    });

    it('sends only users and complete with nothing in scope', async () => {
      const { pull } = setup();

      const lines = await pull();

      expect(new Set(lines.map((line) => line.type))).toEqual(
        new Set(
          lines.some((line) => line.type === 'userDelete') ? ['user', 'userDelete', 'complete'] : ['user', 'complete'],
        ),
      );
      expect(lines.at(-1)?.type).toBe('complete');
    });
  });

  describe('backfill and updates', () => {
    it('sends an album joined after the cursors whole, up to each cursor', async () => {
      const { ctx, db, peer, newScopeAlbum, link, pull } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: member } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
      const assets = [];
      for (let i = 0; i < 2; i++) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id });
        await link(album.id, asset.id);
        assets.push(asset.id);
      }

      // Its rows are newer than the joined album's, so the cursors cover those.
      const first = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: first.owner.id });
      await link(first.album.id, asset.id);

      const cursors = cursorsOf(await pull());
      await ctx.newAlbumUser({ albumId: album.id, userId: first.peerUser });
      const { createId: joinId } = await db
        .selectFrom('album_user')
        .select('createId')
        .where('albumId', '=', album.id)
        .where('userId', '=', first.peerUser)
        .executeTakeFirstOrThrow();
      const lines = await pull(cursors.values());

      const backfill = (type: string) => lines.filter((line) => ackType(line) === type);
      const assetBackfill = backfill('assetBackfill');
      expect(assetBackfill.map((line) => (line.type === 'asset' ? line.data.id : line.type))).toEqual([
        ...assets,
        'ack',
      ]);
      expect(assetBackfill.map((line) => parseAck(line.ack!).updateId)).toEqual([joinId, joinId, joinId]);
      expect(assetBackfill.at(-1)?.ack).toBe(toAck('assetBackfill', joinId, 'complete'));

      const memberBackfill = backfill('memberBackfill');
      expect(memberBackfill.map((line) => (line.type === 'member' ? line.data.userId : line.type)).toSorted()).toEqual(
        [owner.id, member.id, 'ack'].toSorted(),
      );
      expect(ofType(memberBackfill, 'member').map((line) => line.data.instance)).toEqual(['a.example', 'a.example']);
      expect(memberBackfill.at(-1)?.ack).toBe(toAck('memberBackfill', joinId, 'complete'));
      const joined = ofType(lines, 'member').filter((line) => line.data.instance === peer);
      expect(joined.map((line) => ackType(line))).toEqual(['member']);

      const linkBackfill = backfill('linkBackfill');
      expect(linkBackfill.map((line) => (line.type === 'link' ? line.data.assetId : line.type))).toEqual([
        ...assets,
        'ack',
      ]);

      expect(ofType(lines, 'album').map((line) => line.data.id)).toEqual([album.id]);
    });

    it('resumes an album backfill after a row, and skips a finished one', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { user: owner } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      const assets = [];
      for (let i = 0; i < 3; i++) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id });
        await link(album.id, asset.id);
        assets.push(asset.id);
      }
      const first = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: first.owner.id });
      await link(first.album.id, asset.id);

      const cursors = cursorsOf(await pull());
      await ctx.newAlbumUser({ albumId: album.id, userId: first.peerUser });
      const lines = await pull(cursors.values());
      const rows = ofType(lines, 'asset').filter((line) => ackType(line) === 'assetBackfill');
      expect(rows.map((line) => line.data.id)).toEqual(assets);

      const resumed = await pull(withCursor(cursors, rows[0].ack!).values());
      expect(ofType(resumed, 'asset').map((line) => line.data.id)).toEqual(assets.slice(1));

      const { updateId: joinId } = parseAck(rows[0].ack!);
      const skipped = await pull(withCursor(cursors, toAck('assetBackfill', joinId, 'complete')).values());
      expect(ofType(skipped, 'asset')).toEqual([]);
    });

    it('sends an update only for an asset linked by the assetCreate cursor, after the update ack line', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset: old } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, old.id);
      const cursors = cursorsOf(await pull());

      const { asset: fresh } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, fresh.id);
      await wait(2);
      await ctx.newExif({ assetId: old.id, make: 'Canon' });
      await ctx.newExif({ assetId: fresh.id, make: 'Nikon' });
      const lines = await pull(cursors.values());

      const oldLines = assetLines(lines, old.id);
      const freshLines = assetLines(lines, fresh.id);
      expect(oldLines.map((line) => ackType(line))).toEqual(['assetUpdate']);
      expect(oldLines[0].data.exif?.make).toBe('Canon');
      expect(freshLines.map((line) => ackType(line))).toEqual(['assetCreate']);
      expect(freshLines[0].data.exif?.make).toBe('Nikon');

      const complete = parseAck(lines.at(-1)!.ack!);
      const ackAt = lines.findIndex((line) => line.type === 'ack' && ackType(line) === 'assetUpdate');
      expect(lines[ackAt].ack).toBe(toAck('assetUpdate', complete.updateId));
      expect(ackAt).toBeGreaterThan(lines.indexOf(oldLines[0]));
      expect(ackAt).toBeLessThan(lines.indexOf(freshLines[0]));
    });
  });

  describe('the inviter on a member line', () => {
    it('names a local inviter by this instance and their ID', async () => {
      const { ctx, db, peer, newScopeAlbum, pull } = setup();
      const { album, peerUser } = await newScopeAlbum();
      const { user: editor } = await ctx.newUser();
      await recordInviter(db, { albumId: album.id, userId: peerUser, inviterId: editor.id });

      const lines = await pull();

      expect(memberLine(lines, album.id, peer)).toMatchObject({ inviterId: editor.id, inviterInstance: 'a.example' });
    });

    it("names a shadow user's inviter by their ID and instance there, whichever instance sent them", async () => {
      const { ctx, db, peer, other, newScopeAlbum, pull } = setup();
      const { album, peerUser } = await newScopeAlbum();
      const bobRemoteId = randomUUID();
      const bob = await insertShadowUser(db, { instance: peer, remoteId: bobRemoteId, name: 'Bob' });
      const carolRemoteId = randomUUID();
      const carol = await insertShadowUser(db, { instance: other, remoteId: carolRemoteId, name: 'Carol' });
      const { user: eve } = await ctx.newUser();
      await ctx.newAlbumUser({ albumId: album.id, userId: eve.id });
      await recordInviter(db, { albumId: album.id, userId: peerUser, inviterId: bob });
      await recordInviter(db, { albumId: album.id, userId: eve.id, inviterId: carol });

      const lines = await pull();

      expect(memberLine(lines, album.id, peer)).toMatchObject({ inviterId: bobRemoteId, inviterInstance: peer });
      expect(memberLine(lines, album.id, eve.id)).toMatchObject({ inviterId: carolRemoteId, inviterInstance: other });
    });

    it('sends nulls for the owner and for a member with no record', async () => {
      const { ctx, db, peer, newScopeAlbum, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const { user: stranger } = await ctx.newUser();
      await recordInviter(db, { albumId: album.id, userId: stranger.id, inviterId: owner.id });

      const lines = await pull();

      expect(memberLine(lines, album.id, peer)).toMatchObject({ inviterId: null, inviterInstance: null });
      expect(memberLine(lines, album.id, owner.id)).toMatchObject({ inviterId: null, inviterInstance: null });
    });
  });

  describe('contributed assets', () => {
    it('sends a local photo in the caller’s album when linked, and again after a thumbnail is added and after it is trashed', async () => {
      const { ctx, db, peer, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const { asset } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, asset.id);

      const first = await pull();
      expect(assetLines(first, asset.id).map((line) => ackType(line))).toEqual(['assetCreate']);
      expect(ofType(first, 'link')).toEqual([]);

      await wait(2);
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: '/thumbs/a.jpg' });
      const second = await pull(cursorsOf(first).values());
      expect(assetLines(second, asset.id).map((line) => ackType(line))).toEqual(['assetUpdate']);
      expect(assetLines(second, asset.id)[0].data.files.map((file) => file.type)).toEqual([AssetFileType.Thumbnail]);

      await wait(2);
      await ctx.softDeleteAsset(asset.id);
      const third = await pull(cursorsOf(second).values());
      const trashed = assetLines(third, asset.id);
      expect(trashed).toHaveLength(1);
      expect(trashed[0].data.deletedAt).not.toBeNull();
    });

    it('sends the video half of a live photo before its still', async () => {
      const { ctx, db, peer, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const { asset: video } = await ctx.newAsset({
        ownerId: bob.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const { asset: still } = await ctx.newAsset({ ownerId: bob.id, livePhotoVideoId: video.id });
      await link(album.id, still.id);

      const first = await pull();
      const videoAt = first.findIndex((line) => line.type === 'asset' && line.data.id === video.id);
      expect(videoAt).toBeGreaterThanOrEqual(0);
      expect(first[videoAt + 1]).toMatchObject({ type: 'asset', data: { id: still.id }, ack: /^assetCreate\|/ });

      await wait(2);
      await ctx.newAssetFile({ assetId: video.id, type: AssetFileType.Thumbnail, path: '/thumbs/v.jpg' });
      const second = await pull(cursorsOf(first).values());
      expect(assetLines(second, video.id).map((line) => ackType(line))).toEqual(['assetUpdate']);
    });

    it('does not send a remote user’s photo in that album, or a local photo in an album homed at another peer', async () => {
      const { ctx, db, peer, other, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const elsewhere = await newHomedAlbum(ctx, db, other);
      const remoteUser = await insertShadowUser(db, { instance: other, name: randomUUID() });
      const { asset: remote } = await ctx.newAsset({ ownerId: remoteUser });
      const { asset: mine } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, remote.id);
      await link(elsewhere.id, mine.id);

      const first = await pull();
      expect(ofType(first, 'asset')).toEqual([]);

      await wait(2);
      await ctx.newAssetFile({ assetId: remote.id, type: AssetFileType.Thumbnail, path: '/thumbs/r.jpg' });
      await ctx.newAssetFile({ assetId: mine.id, type: AssetFileType.Thumbnail, path: '/thumbs/m.jpg' });
      const second = await pull(cursorsOf(first).values());
      expect(ofType(second, 'asset')).toEqual([]);
    });
  });

  describe('contributed asset deletes', () => {
    it('sends assetDelete for a contributed photo that is deleted, once', async () => {
      const { ctx, db, peer, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const { asset } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, asset.id);
      const first = await pull();
      expect(deletes(first)).toEqual([]);

      await wait(2);
      await db.deleteFrom('asset').where('id', '=', asset.id).execute();
      const second = await pull(cursorsOf(first).values());
      expect(deletes(second)).toEqual([asset.id]);
      expect(ofType(second, 'assetDelete')[0].ack).toMatch(/^assetDelete\|/);

      const third = await pull(cursorsOf(second).values());
      expect(deletes(third)).toEqual([]);
    });

    it('sends assetDelete for a contributed photo that is locked', async () => {
      const { ctx, db, peer, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const { asset } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, asset.id);
      const first = await pull();

      await wait(2);
      await db.updateTable('asset').set({ visibility: AssetVisibility.Locked }).where('id', '=', asset.id).execute();
      await db.deleteFrom('album_asset').where('assetId', '=', asset.id).execute();
      const second = await pull(cursorsOf(first).values());
      expect(deletes(second)).toEqual([asset.id]);

      const third = await pull(cursorsOf(second).values());
      expect(deletes(third)).toEqual([]);
    });

    it('sends nothing for a photo only removed from the album', async () => {
      const { ctx, db, peer, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const { asset } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, asset.id);
      const first = await pull();

      await wait(2);
      await db.deleteFrom('album_asset').where('assetId', '=', asset.id).execute();
      expect(deletes(await pull(cursorsOf(first).values()))).toEqual([]);
    });

    it('sends nothing for an unshared photo that is deleted', async () => {
      const { ctx, db, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: bob.id });
      const first = await pull();

      await wait(2);
      await db.deleteFrom('asset').where('id', '=', asset.id).execute();
      expect(deletes(await pull(cursorsOf(first).values()))).toEqual([]);
    });

    it('sends nothing for a remote user’s photo, or a photo in an album homed at another peer', async () => {
      const { ctx, db, peer, other, link, pull } = setup();
      const { user: bob } = await ctx.newUser();
      const album = await newHomedAlbum(ctx, db, peer);
      const elsewhere = await newHomedAlbum(ctx, db, other);
      const remoteUser = await insertShadowUser(db, { instance: other, name: randomUUID() });
      const { asset: remote } = await ctx.newAsset({ ownerId: remoteUser });
      const { asset: mine } = await ctx.newAsset({ ownerId: bob.id });
      await link(album.id, remote.id);
      await link(elsewhere.id, mine.id);
      const first = await pull();

      await wait(2);
      await db.deleteFrom('asset').where('id', 'in', [remote.id, mine.id]).execute();
      expect(deletes(await pull(cursorsOf(first).values()))).toEqual([]);
    });
  });

  describe('scope, deletes and reset', () => {
    it('sends a third instance’s user once, before their first line, and none for the caller’s users', async () => {
      const { ctx, db, other, newScopeAlbum, link, pull } = setup();
      const { album, owner, peerUser } = await newScopeAlbum();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, asset.id);
      const remoteId = randomUUID();
      const coMember = await insertShadowUser(db, { instance: other, remoteId, name: 'Carol' });
      // Moves the user cursor past the co-member's row.
      await wait(2);
      await ctx.newUser();
      const first = await pull();
      expect(ofType(first, 'user').map((line) => line.data.id)).not.toContain(remoteId);

      const { asset: foreign } = await ctx.newAsset({ ownerId: coMember });
      await link(album.id, foreign.id);
      await ctx.newAlbumUser({ albumId: album.id, userId: coMember });
      const lines = await pull(cursorsOf(first).values());

      const userAt = lines.findIndex((line) => line.type === 'user' && line.data.id === remoteId);
      expect(lines[userAt]).toEqual({
        type: 'user',
        data: { id: remoteId, instance: other, name: 'Carol', deletedAt: null },
      });
      expect(ofType(lines, 'user').filter((line) => line.data.id === remoteId)).toHaveLength(1);
      const assetAt = lines.findIndex((line) => line.type === 'asset' && line.data.id === foreign.id);
      const memberAt = lines.findIndex((line) => line.type === 'member' && line.data.userId === remoteId);
      expect(lines[memberAt]?.data).toMatchObject({ albumId: album.id, userId: remoteId, instance: other });
      expect(userAt).toBeLessThan(assetAt);
      expect(assetAt).toBeLessThan(memberAt);

      for (const pulled of [first, lines]) {
        expect(ofType(pulled, 'user').map((line) => line.data.id)).not.toContain(peerUser);
      }
    });

    it('sends removed members, removed links and left albums as deletes', async () => {
      const { ctx, db, other, newScopeAlbum, link, pull } = setup();
      const { album, owner, peerUser } = await newScopeAlbum();
      const { user: member } = await ctx.newUser();
      await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
      const carolRemoteId = randomUUID();
      const carol = await insertShadowUser(db, { instance: other, remoteId: carolRemoteId, name: 'Carol' });
      await ctx.newAlbumUser({ albumId: album.id, userId: carol });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, asset.id);
      const { asset: remote } = await ctx.newAsset({ ownerId: carol });
      const remoteId = await insertRemoteAssetRow(db, remote.id, other);
      await link(album.id, remote.id);
      const { album: left } = await newScopeAlbum(peerUser);
      const cursors = cursorsOf(await pull());

      const removeMember = async (albumId: string, userId: string) => {
        await wait(2);
        await db.deleteFrom('album_user').where('albumId', '=', albumId).where('userId', '=', userId).execute();
      };
      const removeLink = async (assetId: string) => {
        await wait(2);
        await db.deleteFrom('album_asset').where('albumId', '=', album.id).where('assetId', '=', assetId).execute();
      };
      await removeMember(album.id, member.id);
      await removeMember(album.id, carol);
      await removeLink(asset.id);
      await removeLink(remote.id);
      await removeMember(left.id, peerUser);
      const lines = await pull(cursors.values());

      expect(ofType(lines, 'memberDelete').map((line) => line.data)).toEqual([
        { albumId: album.id, userId: member.id, instance: 'a.example' },
        { albumId: album.id, userId: carolRemoteId, instance: other },
      ]);
      expect(ofType(lines, 'linkDelete').map((line) => line.data)).toEqual([
        { albumId: album.id, assetId: asset.id, assetInstance: 'a.example' },
        { albumId: album.id, assetId: remoteId, assetInstance: other },
      ]);
      expect(ofType(lines, 'albumDelete').map((line) => line.data)).toEqual([{ albumId: left.id }]);
    });

    it("sends link deletes for the photos of a removed member, and none for another member's", async () => {
      const { ctx, db, other, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const carol = await insertShadowUser(db, { instance: other, name: 'Carol' });
      await ctx.newAlbumUser({ albumId: album.id, userId: carol });
      const { asset: kept } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, kept.id);
      const { asset: remote } = await ctx.newAsset({ ownerId: carol });
      const remoteId = await insertRemoteAssetRow(db, remote.id, other);
      await link(album.id, remote.id);
      const cursors = cursorsOf(await pull());

      await wait(2);
      await db.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', carol).execute();
      await new AlbumAssetRepository(db).removeAssetsOwnedBy(album.id, carol);
      const lines = await pull(cursors.values());

      expect(ofType(lines, 'linkDelete').map((line) => line.data)).toEqual([
        { albumId: album.id, assetId: remoteId, assetInstance: other },
      ]);
    });

    it('names a deleted remote asset by its origin in the link delete', async () => {
      const { ctx, db, other, newScopeAlbum, link, pull } = setup();
      const { album } = await newScopeAlbum();
      const carol = await insertShadowUser(db, { instance: other, name: 'Carol' });
      const { asset: remote } = await ctx.newAsset({ ownerId: carol });
      const remoteId = await insertRemoteAssetRow(db, remote.id, other);
      await link(album.id, remote.id);
      const cursors = cursorsOf(await pull());

      await wait(2);
      await new RemoteAssetRepository().deleteAll(db, [remote.id]);
      const lines = await pull(cursors.values());

      expect(ofType(lines, 'linkDelete').map((line) => line.data)).toEqual([
        { albumId: album.id, assetId: remoteId, assetInstance: other },
      ]);
    });

    it('resets a pull whose complete cursor is older than 30 days', async () => {
      const { pull } = setup();

      await expect(pull([toAck('complete', idAt(Date.now() - 31 * DAY))])).resolves.toEqual([
        { type: 'reset', data: {} },
      ]);
      const recent = await pull([toAck('complete', idAt(Date.now() - 29 * DAY))]);
      expect(recent.at(-1)?.type).toBe('complete');
      expect(ofType(recent, 'reset')).toEqual([]);
    });

    it("names a remote asset, its video half, its link and an album thumbnail by the owner's instance", async () => {
      const { ctx, db, other, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const ownerRemoteId = randomUUID();
      const coMember = await insertShadowUser(db, { instance: other, remoteId: ownerRemoteId, name: 'Carol' });
      const remote = (id: string) => `fedimmich://${other}/${id}/original.jpg`;
      const [videoRemoteId, stillRemoteId] = [randomUUID(), randomUUID()];
      const { asset: video } = await ctx.newAsset({
        ownerId: coMember,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
        originalPath: remote(videoRemoteId),
      });
      const { asset: still } = await ctx.newAsset({
        ownerId: coMember,
        livePhotoVideoId: video.id,
        originalPath: remote(stillRemoteId),
      });
      await insertRemoteAssetRow(db, video.id, other, videoRemoteId);
      await insertRemoteAssetRow(db, still.id, other, stillRemoteId);
      const { asset: local } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, still.id);
      await link(album.id, local.id);
      await db.updateTable('album').set({ albumThumbnailAssetId: still.id }).where('id', '=', album.id).execute();

      const lines = await pull();

      expect(assetLines(lines, stillRemoteId)).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            ownerId: ownerRemoteId,
            ownerInstance: other,
            livePhotoVideoId: videoRemoteId,
            originalPath: remote(stillRemoteId),
          }),
        }),
      ]);
      expect(assetLines(lines, videoRemoteId)).toHaveLength(1);
      expect(assetLines(lines, local.id)[0].data).toMatchObject({ ownerId: owner.id, ownerInstance: 'a.example' });
      expect(ofType(lines, 'link').map((line) => line.data)).toEqual([
        { albumId: album.id, assetId: stillRemoteId, assetInstance: other },
        { albumId: album.id, assetId: local.id, assetInstance: 'a.example' },
      ]);
      expect(ofType(lines, 'album')[0].data).toMatchObject({
        ownerId: owner.id,
        thumbnailAssetId: stillRemoteId,
        thumbnailAssetInstance: other,
      });
    });

    it('skips an asset whose original has no extension', async () => {
      const { ctx, newScopeAlbum, link, pull } = setup();
      const { album, owner } = await newScopeAlbum();
      const { asset: unnamed } = await ctx.newAsset({ ownerId: owner.id, originalPath: '/data/upload/unnamed' });
      const { asset: named } = await ctx.newAsset({ ownerId: owner.id });
      await link(album.id, unnamed.id);
      await link(album.id, named.id);

      const lines = await pull();

      expect(assetLines(lines, unnamed.id)).toEqual([]);
      expect(assetLines(lines, named.id)).toHaveLength(1);
    });
  });
});
