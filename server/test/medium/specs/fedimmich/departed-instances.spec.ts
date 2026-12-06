import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetFileType, AssetType } from 'src/enum.js';
import { DepartedInstanceSweep } from 'src/fedimmich/departed-instances.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser } from 'test/utils.js';

const LISTED = 'listed.example';
const GONE = 'gone.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const evict = vi.fn().mockResolvedValue(undefined);
  const sut = new DepartedInstanceSweep(
    db,
    { evict } as unknown as Resolver,
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    new ShadowUserRepository(db),
    new PeerCursorRepository(db),
    LoggingRepository.create(),
  );

  const remoteAsset = async (instance: string, livePhotoVideoId?: string) => {
    const ownerId = await insertShadowUser(db, { instance, name: 'Owner' });
    return remoteAssetOf(ownerId, instance, livePhotoVideoId);
  };

  const remoteAssetOf = async (ownerId: string, instance: string, livePhotoVideoId?: string) => {
    const id = randomUUID();
    const originalPath = `fedimmich://${instance}/${id}/original.jpg`;
    const { asset } = await ctx.newAsset({ id, ownerId, originalPath, type: AssetType.Image, livePhotoVideoId });
    await db
      .insertInto('asset_file')
      .values({
        assetId: asset.id,
        type: AssetFileType.Thumbnail,
        path: `fedimmich://${instance}/${id}/thumb.jpg`,
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      })
      .execute();
    await insertRemoteAssetRow(db, asset.id, instance);
    return { id: asset.id, ownerId, originalPath, thumbPath: `fedimmich://${instance}/${id}/thumb.jpg` };
  };

  const remoteAlbum = async (home: string, assetIds: string[] = []) => {
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id }, assetIds);
    await db
      .withTables<{ fedimmich_remote_album: { albumId: string; home: string; remoteId: string } }>()
      .insertInto('fedimmich_remote_album')
      .values({ albumId: album.id, home, remoteId: randomUUID() })
      .execute();
    return { albumId: album.id, member: owner.id };
  };

  const assetExists = async (id: string) =>
    (await db.selectFrom('asset').select('id').where('id', '=', id).executeTakeFirst()) !== undefined;
  const albumExists = async (id: string) =>
    (await db.selectFrom('album').select('id').where('id', '=', id).executeTakeFirst()) !== undefined;
  const userExists = async (id: string) =>
    (await db.selectFrom('user').select('id').where('id', '=', id).executeTakeFirst()) !== undefined;

  const user = (id: string) =>
    db
      .selectFrom('user')
      .select(['profileImagePath', 'profileChangedAt', 'updateId'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  const shadowWithAvatar = async (instance: string) => {
    const id = await insertShadowUser(db, {
      instance,
      name: 'Avatar',
      avatar: { changedAt: new Date('2026-01-01T00:00:00.000Z'), extension: 'webp' },
    });
    const { profileImagePath } = await user(id);
    return { id, path: profileImagePath };
  };

  const setCursor = (instance: string) =>
    sql`INSERT INTO fedimmich_peer_cursor ("instance", "type", "ack") VALUES (${instance}, 'user', 'x')`.execute(db);
  const cursorInstances = async () => {
    const { rows } = await sql<{ instance: string }>`SELECT instance FROM fedimmich_peer_cursor`.execute(db);
    return rows.map(({ instance }) => instance);
  };

  return {
    ctx,
    sut,
    evict,
    remoteAsset,
    remoteAssetOf,
    remoteAlbum,
    assetExists,
    albumExists,
    userExists,
    user,
    shadowWithAvatar,
    setCursor,
    cursorInstances,
  };
};

describe(DepartedInstanceSweep.name, () => {
  it('deletes albums homed at an unlisted instance and keeps the others', async () => {
    const { sut, remoteAlbum, albumExists } = setup();
    const gone = await remoteAlbum(GONE);
    const kept = await remoteAlbum(LISTED);

    await sut.run([LISTED]);

    expect(await albumExists(gone.albumId)).toBe(false);
    expect(await albumExists(kept.albumId)).toBe(true);
  });

  it('deletes unlinked assets of an unlisted instance and evicts their files', async () => {
    const { sut, remoteAsset, assetExists, evict } = setup();
    const asset = await remoteAsset(GONE);

    await sut.run([LISTED]);

    expect(await assetExists(asset.id)).toBe(false);
    expect(evict).toHaveBeenCalledWith(asset.originalPath);
    expect(evict).toHaveBeenCalledWith(asset.thumbPath);
  });

  it('keeps an asset a listed instance’s album holds, and the video half of a held still', async () => {
    const { sut, remoteAssetOf, remoteAlbum, assetExists } = setup();
    const ownerId = await insertShadowUser(db, { instance: GONE, name: 'Owner' });
    const video = await remoteAssetOf(ownerId, GONE);
    const still = await remoteAssetOf(ownerId, GONE, video.id);
    const held = await remoteAssetOf(ownerId, GONE);
    await remoteAlbum(LISTED, [still.id, held.id]);

    await sut.run([LISTED]);

    expect(await assetExists(held.id)).toBe(true);
    expect(await assetExists(still.id)).toBe(true);
    expect(await assetExists(video.id)).toBe(true);
  });

  it('frees the video half of a still it deletes', async () => {
    const { sut, remoteAssetOf, assetExists } = setup();
    const ownerId = await insertShadowUser(db, { instance: GONE, name: 'Owner' });
    const video = await remoteAssetOf(ownerId, GONE);
    const still = await remoteAssetOf(ownerId, GONE, video.id);

    await sut.run([LISTED]);

    expect(await assetExists(still.id)).toBe(false);
    expect(await assetExists(video.id)).toBe(false);
  });

  it('leaves unlinked assets of a listed instance and local assets alone', async () => {
    const { sut, remoteAsset, ctx, assetExists } = setup();
    const listed = await remoteAsset(LISTED);
    const { user: local } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: local.id });

    await sut.run([LISTED]);

    expect(await assetExists(listed.id)).toBe(true);
    expect(await assetExists(asset.id)).toBe(true);
  });

  it('deletes an unused user of an unlisted instance and evicts the avatar', async () => {
    const { sut, shadowWithAvatar, userExists, evict } = setup();
    const { id, path } = await shadowWithAvatar(GONE);

    await sut.run([LISTED]);

    expect(await userExists(id)).toBe(false);
    expect(evict).toHaveBeenCalledWith(path);
  });

  it('keeps a user who is in a local album, with the avatar cleared', async () => {
    const { sut, shadowWithAvatar, ctx, user, evict } = setup();
    const { id, path } = await shadowWithAvatar(GONE);
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    await ctx.newAlbumUser({ albumId: album.id, userId: id });
    const before = await user(id);

    await sut.run([LISTED]);

    const after = await user(id);
    expect(after.profileImagePath).toBe('');
    expect(after.profileChangedAt.getTime()).toBeGreaterThan(before.profileChangedAt.getTime());
    expect(evict).toHaveBeenCalledWith(path);
  });

  it('leaves users of a listed instance alone', async () => {
    const { sut, shadowWithAvatar, user, userExists, evict } = setup();
    const { id, path } = await shadowWithAvatar(LISTED);

    await sut.run([LISTED]);

    expect(await userExists(id)).toBe(true);
    const { profileImagePath } = await user(id);
    expect(profileImagePath).toBe(path);
    expect(evict).not.toHaveBeenCalled();
  });

  it('clears the cursors of an unlisted instance and keeps the others', async () => {
    const { sut, setCursor, cursorInstances } = setup();
    await setCursor(GONE);
    await setCursor(LISTED);

    await sut.run([LISTED]);

    const instances = await cursorInstances();
    expect(instances).toContain(LISTED);
    expect(instances).not.toContain(GONE);
  });

  it('writes nothing on a second run', async () => {
    const { sut, remoteAsset, shadowWithAvatar, remoteAlbum, ctx, user } = setup();
    await remoteAsset(GONE);
    await remoteAlbum(GONE);
    const { id } = await shadowWithAvatar(GONE);
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    await ctx.newAlbumUser({ albumId: album.id, userId: id });
    await sut.run([LISTED]);
    const before = await user(id);

    await sut.run([LISTED]);

    expect(await user(id)).toEqual(before);
  });

  it('sweeps every instance when the list is empty', async () => {
    const { sut, remoteAsset, assetExists } = setup();
    const asset = await remoteAsset(LISTED);

    await sut.run([]);

    expect(await assetExists(asset.id)).toBe(false);
  });

  it('deletes more assets than one chunk holds', async () => {
    const { sut, remoteAssetOf, assetExists } = setup();
    sut.chunkSize = 2;
    const ownerId = await insertShadowUser(db, { instance: GONE, name: 'Owner' });
    const assets = [];
    for (let i = 0; i < 5; i++) {
      assets.push(await remoteAssetOf(ownerId, GONE));
    }

    await sut.run([LISTED]);

    for (const { id } of assets) {
      expect(await assetExists(id)).toBe(false);
    }
  });
});
