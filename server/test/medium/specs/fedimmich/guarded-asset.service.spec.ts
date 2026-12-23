import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AssetOrder, AssetVisibility } from 'src/enum.js';
import { GuardedAssetService } from 'src/fedimmich/guarded-asset.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, insertShadowUser, upsertRemoteAlbum } from 'test/utils.js';

describe(GuardedAssetService.name, () => {
  let db: Kysely<DB>;

  beforeAll(async () => {
    db = await getKyselyDB();
  });

  /** A photo of Dan, in an album of another server and in a local one when asked. */
  const setup = async ({ remote = false, local = false } = {}) => {
    const { sut, ctx } = newMediumService(GuardedAssetService, {
      database: db,
      real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
      mock: [EventRepository, LoggingRepository, ResourceRepository, WebsocketRepository],
    });
    ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
    Object.assign(sut, { db, remoteAlbumRepository: new RemoteAlbumRepository() });

    const { user: dan } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: dan.id });
    if (local) {
      await ctx.newAlbum({ ownerId: dan.id }, [asset.id]);
    }
    if (remote) {
      const shadowBob = await insertShadowUser(db, { instance: 'bob.test', name: 'Bob' });
      const album = await db.transaction().execute((trx) =>
        upsertRemoteAlbum(trx, 'bob.test', {
          remoteId: factory.uuid(),
          ownerId: shadowBob,
          albumName: 'Trip',
          description: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          albumThumbnailAssetId: null,
          isActivityEnabled: true,
          order: AssetOrder.Desc,
        }),
      );
      await ctx.newAlbumAsset({ albumId: album, assetId: asset.id });
    }
    return {
      sut,
      asset,
      auth: factory.auth({ user: { id: dan.id }, session: { hasElevatedPermission: true } }),
      assetRow: () => ctx.get(AssetRepository).getById(asset.id),
    };
  };

  it('refuses to lock a photo in an album of another server, and changes nothing', async () => {
    const { sut, asset, auth, assetRow } = await setup({ remote: true });

    await expect(sut.update(auth, asset.id, { visibility: AssetVisibility.Locked, isFavorite: true })).rejects.toThrow(
      BadRequestException,
    );

    await expect(assetRow()).resolves.toMatchObject({ visibility: AssetVisibility.Timeline, isFavorite: false });
  });

  it('locks a photo in a local album', async () => {
    const { sut, asset, auth, assetRow } = await setup({ local: true });

    await sut.update(auth, asset.id, { visibility: AssetVisibility.Locked });

    await expect(assetRow()).resolves.toMatchObject({ visibility: AssetVisibility.Locked });
  });

  it('locks a photo in no album', async () => {
    const { sut, asset, auth, assetRow } = await setup();

    await sut.update(auth, asset.id, { visibility: AssetVisibility.Locked });

    await expect(assetRow()).resolves.toMatchObject({ visibility: AssetVisibility.Locked });
  });

  it('updates another field of a photo in an album of another server', async () => {
    const { sut, asset, auth, assetRow } = await setup({ remote: true });

    await sut.update(auth, asset.id, { isFavorite: true });

    await expect(assetRow()).resolves.toMatchObject({ isFavorite: true });
  });

  it('unlocks a photo in an album of another server', async () => {
    const { sut, asset, auth, assetRow } = await setup({ remote: true });
    await db.updateTable('asset').set({ visibility: AssetVisibility.Locked }).where('id', '=', asset.id).execute();

    await sut.update(auth, asset.id, { visibility: AssetVisibility.Timeline });

    await expect(assetRow()).resolves.toMatchObject({ visibility: AssetVisibility.Timeline });
  });
});
