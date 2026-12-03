import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { AlbumUserRole, AssetType, AssetVisibility } from 'src/enum.js';
import { PeerApplyRepository } from 'src/fedimmich/peer-apply.repository.js';
import { PeerApplyService } from 'src/fedimmich/peer-apply.service.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { Tables } from 'src/fedimmich/peer-sync-base.js';
import { PeerSyncLine, SyncRequestSchema } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const A = 'a.example';
const B = 'b.example';
const C = 'c.example';

const opened: Kysely<DB>[] = [];

const newDatabase = async () => {
  const db = await getKyselyDB();
  opened.push(db);
  return db;
};

afterAll(async () => {
  await Promise.all(opened.map((db) => db.destroy()));
});

const actAs = (instance: string, trusted: string) => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', instance);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', trusted);
};

/** A's lines for B, from B's cursors. */
const pull = async (a: Kysely<DB>, cursors: string[] = []) => {
  actAs(A, B);
  // Two v7 ids from the same millisecond sort at random.
  await wait(2);
  const response = new PassThrough();
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  const sut = new PeerSyncService(new PeerSyncRepository(a), LoggingRepository.create());
  await sut.stream(B, SyncRequestSchema.parse({ cursors }).cursors, response);
  return Buffer.concat(chunks)
    .toString()
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text) as PeerSyncLine);
};

/** Groups that each end on an acked line. */
const groups = (lines: PeerSyncLine[]) => {
  const result: PeerSyncLine[][] = [[]];
  for (const line of lines) {
    result.at(-1)!.push(line);
    if (line.ack) {
      result.push([]);
    }
  }
  return result.filter((group) => group.length > 0);
};

const newPuller = (b: Kysely<DB>) => {
  const sut = new PeerApplyService(
    new PeerApplyRepository(b),
    new ShadowUserRepository(b),
    new RemoteAlbumRepository(b),
    new PeerCursorRepository(b),
    { evict: vi.fn() } as unknown as Resolver,
    LoggingRepository.create(),
  );
  return (lines: PeerSyncLine[]) => {
    actAs(B, A);
    return sut.applyBatch(A, lines);
  };
};

/** The rows a pull writes, without the IDs and times each database makes for itself. */
const snapshot = async (db: Kysely<DB>) => ({
  users: await db
    .withTables<Tables>()
    .selectFrom('user')
    .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'user.id')
    .select(['user.id', 'user.name', 'user.email', 'fedimmich_shadow_user.instance'])
    .orderBy('user.id')
    .execute(),
  homes: await db.withTables<Tables>().selectFrom('fedimmich_remote_album').selectAll().orderBy('albumId').execute(),
  albums: await db
    .selectFrom('album')
    .select(['id', 'albumName', 'description', 'createdAt', 'order', 'albumThumbnailAssetId'])
    .orderBy('id')
    .execute(),
  members: await db
    .selectFrom('album_user')
    .select(['albumId', 'userId', 'role'])
    .orderBy(['albumId', 'userId'])
    .execute(),
  links: await db.selectFrom('album_asset').select(['albumId', 'assetId']).orderBy(['albumId', 'assetId']).execute(),
  assets: await db
    .selectFrom('asset')
    .select(['id', 'ownerId', 'originalPath', 'checksum', 'livePhotoVideoId', 'visibility', 'status'])
    .orderBy('id')
    .execute(),
});

const updateIds = async (db: Kysely<DB>) => [
  await db.selectFrom('user').select(['id', 'updateId']).orderBy('id').execute(),
  await db.selectFrom('album').select(['id', 'updateId']).orderBy('id').execute(),
  await db.selectFrom('album_user').select(['albumId', 'userId', 'updateId']).orderBy(['albumId', 'userId']).execute(),
  await db
    .selectFrom('album_asset')
    .select(['albumId', 'assetId', 'updateId'])
    .orderBy(['albumId', 'assetId'])
    .execute(),
  await db.selectFrom('asset').select(['id', 'updateId']).orderBy('id').execute(),
];

describe('a pull from one instance into another', () => {
  it('gives the local member the shadow album, follows changes, and is idempotent', async () => {
    const [a, b] = [await newDatabase(), await newDatabase()];
    const bob = randomUUID();
    const carol = randomUUID();

    // A: Dan's album, shared with shadow Bob of B and shadow Carol of C, with a plain asset and a live photo.
    const { ctx: onA } = newMediumService(BaseService, { database: a, real: [], mock: [LoggingRepository] });
    const { user: dan } = await onA.newUser({ name: 'Dan' });
    await new ShadowUserRepository(a).upsert({ instance: B, userId: bob, name: 'Bob' });
    await new ShadowUserRepository(a).upsert({ instance: C, userId: carol, name: 'Carol' });
    const { album } = await onA.newAlbum({ ownerId: dan.id, albumName: 'Trip' });
    const { asset: plain } = await onA.newAsset({ ownerId: dan.id });
    const { asset: video } = await onA.newAsset({
      ownerId: dan.id,
      type: AssetType.Video,
      visibility: AssetVisibility.Hidden,
    });
    const { asset: still } = await onA.newAsset({ ownerId: dan.id, livePhotoVideoId: video.id });
    for (const assetId of [plain.id, still.id]) {
      await wait(2);
      await onA.newAlbumAsset({ albumId: album.id, assetId });
    }
    await onA.newAlbumUser({ albumId: album.id, userId: bob, role: AlbumUserRole.Editor });
    await onA.newAlbumUser({ albumId: album.id, userId: carol, role: AlbumUserRole.Viewer });

    // B: Bob is a local user with the same ID.
    const { ctx: onB } = newMediumService(BaseService, { database: b, real: [], mock: [LoggingRepository] });
    const { user: bobOnB } = await onB.newUser({ id: bob, name: 'Bob' });
    const applyOnB = newPuller(b);

    // 1. The whole stream in one batch.
    const first = await pull(a);
    const outcomes = await applyOnB(first);
    expect(outcomes.filter(({ outcome }) => outcome === 'skipped')).toEqual([]);
    // Before AlbumService runs, which fills in album thumbnails.
    const afterFirst = await snapshot(b);

    const albums = newMediumService(AlbumService, {
      database: b,
      real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
      mock: [LoggingRepository],
    }).sut;
    const auth = factory.auth({ user: bobOnB });
    const role = (users: { user: { id: string }; role: AlbumUserRole }[], id: string) =>
      users.find(({ user }) => user.id === id)?.role;

    const [listed] = await albums.getAll(auth, {});
    expect(listed).toMatchObject({ id: album.id, albumName: 'Trip', assetCount: 2 });
    const got = await albums.get(auth, album.id);
    expect(got).toMatchObject({ id: album.id, assetCount: 2 });
    expect(role(got.albumUsers, dan.id)).toBe(AlbumUserRole.Owner);
    expect(role(got.albumUsers, bob)).toBe(AlbumUserRole.Editor);
    expect(role(got.albumUsers, carol)).toBe(AlbumUserRole.Viewer);

    const shadows = new ShadowUserRepository(b);
    expect(await shadows.get(dan.id)).toMatchObject({ instance: A });
    expect(await shadows.isIndirect(carol, [A])).toBe(true);
    expect(await new RemoteAlbumRepository(b).getHome(album.id)).toBe(A);
    expect(
      await b.selectFrom('asset').select('livePhotoVideoId').where('id', '=', still.id).executeTakeFirst(),
    ).toEqual({ livePhotoVideoId: video.id });

    // 2. Rename the album, add an asset and remove Carol on A, then pull from B's cursors.
    await a.updateTable('album').set({ albumName: 'Holiday' }).where('id', '=', album.id).execute();
    const { asset: added } = await onA.newAsset({ ownerId: dan.id });
    await wait(2);
    await onA.newAlbumAsset({ albumId: album.id, assetId: added.id });
    await a.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', carol).execute();

    const cursors = new PeerCursorRepository(b);
    await applyOnB(await pull(a, await cursors.getAll(A)));

    const changed = await albums.get(auth, album.id);
    expect(changed).toMatchObject({ albumName: 'Holiday', assetCount: 3 });
    expect(role(changed.albumUsers, carol)).toBeUndefined();

    // 3. Nothing new: only complete arrives, and no row on B moves.
    const before = await updateIds(b);
    const again = await pull(a, await cursors.getAll(A));
    expect(again.map(({ type }) => type)).toEqual(['complete']);
    await applyOnB(again);
    expect(await updateIds(b)).toEqual(before);

    // 4. The first stream, applied one group per batch into a fresh B, writes the same rows.
    const fresh = await newDatabase();
    const { ctx: onFresh } = newMediumService(BaseService, { database: fresh, real: [], mock: [LoggingRepository] });
    await onFresh.newUser({ id: bob, name: 'Bob', email: bobOnB.email });
    const applyOnFresh = newPuller(fresh);
    for (const group of groups(first)) {
      await applyOnFresh(group);
    }
    const bobRow = (rows: Awaited<ReturnType<typeof snapshot>>) => ({
      ...rows,
      users: rows.users.filter(({ id }) => id !== bob),
    });
    expect(bobRow(await snapshot(fresh))).toEqual(bobRow(afterFirst));
  });
});
