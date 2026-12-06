import { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { AlbumUserRole, AssetFileType, AssetType, AssetVisibility } from 'src/enum.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { SyncRequestSchema } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { BaseService } from 'src/services/base.service.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, insertShadowUser, newNoHoldWaker, wait } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const THIRD = 'c.example';
const TAKEN = new Date('2026-01-15T12:00:00.000Z');

let db: Kysely<DB>;
const senders: Kysely<DB>[] = [];

beforeAll(async () => {
  db = await getKyselyDB();
});

afterEach(async () => {
  await Promise.all(senders.splice(0).map((sender) => sender.destroy()));
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', PEER);
});

/** On the peer: Dan's album, shared with Alice of this instance and Carol of a third, holding a photo and a live photo. */
const newPeerAlbum = async (aliceId: string) => {
  const sender = await getKyselyDB();
  senders.push(sender);
  const { ctx } = newMediumService(BaseService, { database: sender, real: [], mock: [LoggingRepository] });
  const { user: dan } = await ctx.newUser({ name: 'Dan' });
  const alice = await insertShadowUser(sender, { instance: THIS, remoteId: aliceId, name: 'Alice' });
  const carol = await insertShadowUser(sender, { instance: THIRD, name: 'Carol' });

  const newAsset = async (originalPath: string, overrides = {}) => {
    const { asset } = await ctx.newAsset({
      ownerId: dan.id,
      originalPath,
      checksum: randomBytes(20),
      fileCreatedAt: TAKEN,
      localDateTime: TAKEN,
      ...overrides,
    });
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: `/data/thumbs/${asset.id}.webp` });
    // Immich's timeline only shows assets with EXIF, which metadata extraction always writes.
    await ctx.newExif({ assetId: asset.id, make: 'Canon', city: 'Paris' });
    return asset;
  };
  const photo = await newAsset('/data/upload/photo.jpg');
  const video = await newAsset('/data/upload/clip.mov', { type: AssetType.Video, visibility: AssetVisibility.Hidden });
  const still = await newAsset('/data/upload/still.heic', { livePhotoVideoId: video.id });

  const { album } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip' }, [photo.id, still.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: alice, role: AlbumUserRole.Editor });
  await ctx.newAlbumUser({ albumId: album.id, userId: carol, role: AlbumUserRole.Viewer });
  await sender.updateTable('album').set({ albumThumbnailAssetId: photo.id }).where('id', '=', album.id).execute();

  /** The peer's stream to this instance, from these cursors. */
  const pull = async (acks: string[] = []) => {
    await wait(2);
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', PEER);
    const response = new PassThrough();
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const { cursors } = SyncRequestSchema.parse({ cursors: acks });
    const service = new PeerSyncService(new PeerSyncRepository(sender), LoggingRepository.create(), newNoHoldWaker());
    await service.stream(THIS, cursors, response);
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);

    return Buffer.concat(chunks)
      .toString()
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => JSON.parse(text) as unknown);
  };

  const lines = await pull();
  return { sender, pull, lines, album, photo, still, video, alice, carol };
};

const apply = (lines: unknown[]) => {
  const logger = LoggingRepository.create();
  const shadowUsers = new ShadowUserRepository(db);
  const remoteAlbums = new RemoteAlbumRepository();
  const remoteAssets = new RemoteAssetRepository();
  const users = new PeerUserHandlers(shadowUsers);
  const albums = new PeerAlbumHandlers(remoteAlbums, remoteAssets, shadowUsers, logger);
  const assets = new PeerAssetHandlers(remoteAlbums, remoteAssets, shadowUsers, logger);
  const applier = new PeerSyncApplier(db, new PeerCursorRepository(db), {
    user: users.user,
    userDelete: users.userDelete,
    album: albums.album,
    albumDelete: albums.albumDelete,
    member: albums.member,
    memberDelete: albums.memberDelete,
    asset: assets.asset,
    link: assets.link,
    linkDelete: assets.linkDelete,
  });
  return applier.apply(PEER, Readable.from(lines));
};

/** Every updateId of the shadow album, its members and links, and the given assets. */
const getUpdateIds = async (albumId: string, assetIds: string[]) => {
  const userIds = db.selectFrom('album_user').select('userId').where('albumId', '=', albumId);
  return {
    album: await db.selectFrom('album').select('updateId').where('id', '=', albumId).execute(),
    members: await db
      .selectFrom('album_user')
      .select('updateId')
      .where('albumId', '=', albumId)
      .orderBy('userId')
      .execute(),
    links: await db
      .selectFrom('album_asset')
      .select('updateId')
      .where('albumId', '=', albumId)
      .orderBy('assetId')
      .execute(),
    users: await db.selectFrom('user').select('updateId').where('id', 'in', userIds).orderBy('id').execute(),
    assets: await db.selectFrom('asset').select('updateId').where('id', 'in', assetIds).orderBy('id').execute(),
    exif: await db.selectFrom('asset_exif').select('updateId').where('assetId', 'in', assetIds).execute(),
    files: await db
      .selectFrom('asset_file')
      .select('updateId')
      .where('assetId', 'in', assetIds)
      .orderBy('id')
      .execute(),
  };
};

describe('shadow album', () => {
  it("turns a peer's album into a shadow album that Immich's album and timeline APIs return", async () => {
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user: alice } = await ctx.newUser({ name: 'Alice' });
    const { lines, album, photo, still, video } = await newPeerAlbum(alice.id);

    await expect(apply(lines)).resolves.toBe(true);

    const remoteAssets = new RemoteAssetRepository();
    const albumId = (await new RemoteAlbumRepository().find(db, PEER, album.id))!;
    const [photoId, stillId, videoId] = await Promise.all(
      [photo, still, video].map(async ({ id }) => (await remoteAssets.find(db, PEER, id))!),
    );
    const before = await getUpdateIds(albumId, [photoId, stillId, videoId]);
    const auth = factory.auth({ user: { id: alice.id } });

    const { sut: albums } = newMediumService(AlbumService, {
      database: db,
      real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
      mock: [LoggingRepository],
    });
    const response = await albums.get(auth, albumId);
    expect(response).toMatchObject({
      albumName: 'Trip',
      albumThumbnailAssetId: photoId,
      assetCount: 2,
      shared: true,
    });
    expect(
      response.albumUsers
        .map(({ user, role }) => ({ name: user.name, role }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: 'Alice', role: AlbumUserRole.Editor },
      { name: 'Carol', role: AlbumUserRole.Viewer },
      { name: 'Dan', role: AlbumUserRole.Owner },
    ]);

    const { sut: timeline } = newMediumService(TimelineService, {
      database: db,
      real: [AccessRepository, AssetRepository, PartnerRepository],
      mock: [LoggingRepository],
    });
    await expect(timeline.getTimeBuckets(auth, { albumId })).resolves.toEqual([{ timeBucket: '2026-01-01', count: 2 }]);
    const bucket = JSON.parse(await timeline.getTimeBucket(auth, { albumId, timeBucket: '2026-01-01' }));
    expect(bucket.id.toSorted()).toEqual([photoId, stillId].toSorted());
    expect(bucket.livePhotoVideoId[bucket.id.indexOf(stillId)]).toBe(videoId);
    expect(bucket.city[bucket.id.indexOf(photoId)]).toBe('Paris');

    await expect(apply(lines)).resolves.toBe(true);
    expect(await getUpdateIds(albumId, [photoId, stillId, videoId])).toEqual(before);
  });

  it('removes an unlinked asset, a removed member and a left album, and keeps the asset rows', async () => {
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user: alice } = await ctx.newUser({ name: 'Alice' });
    const { sender, pull, lines, album, photo, still, video, alice: senderAlice, carol } = await newPeerAlbum(alice.id);
    const cursors = new PeerCursorRepository(db);
    await db.transaction().execute((trx) => cursors.clear(trx, PEER));
    await expect(apply(lines)).resolves.toBe(true);

    const remoteAssets = new RemoteAssetRepository();
    const albumId = (await new RemoteAlbumRepository().find(db, PEER, album.id))!;
    const auth = factory.auth({ user: { id: alice.id } });
    const { sut: albums } = newMediumService(AlbumService, {
      database: db,
      real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
      mock: [LoggingRepository],
    });
    const removeMember = (userId: string) =>
      sender.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', userId).execute();

    await sender.deleteFrom('album_asset').where('albumId', '=', album.id).where('assetId', '=', photo.id).execute();
    await removeMember(carol);
    await expect(apply(await pull(await cursors.get(PEER)))).resolves.toBe(true);

    const response = await albums.get(auth, albumId);
    expect(response).toMatchObject({ assetCount: 1 });
    expect(response.albumUsers.map(({ user }) => user.name).toSorted()).toEqual(['Alice', 'Dan']);

    await removeMember(senderAlice);
    await expect(apply(await pull(await cursors.get(PEER)))).resolves.toBe(true);

    await expect(albums.get(auth, albumId)).rejects.toThrow();
    for (const { id } of [photo, still, video]) {
      await expect(remoteAssets.find(db, PEER, id)).resolves.toBeDefined();
    }
  });
});
