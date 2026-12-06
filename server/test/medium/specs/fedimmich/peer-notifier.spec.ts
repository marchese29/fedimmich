import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { createPeerSyncApplier } from 'src/fedimmich/create-peer-sync-applier.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerNotifier } from 'src/fedimmich/peer-notifier.js';
import { toAck } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', PEER);
});

const setup = async () => {
  const logger = LoggingRepository.create();
  const emit = vi.fn().mockResolvedValue(true);
  const cursors = new PeerCursorRepository(db);
  const shadowUsers = new ShadowUserRepository(db);
  const notifier = new PeerNotifier(
    new AlbumRepository(db),
    shadowUsers,
    { emit } as unknown as EventRepository,
    logger,
  );
  const albums = new PeerAlbumHandlers(new RemoteAlbumRepository(), new RemoteAssetRepository(), shadowUsers, logger);
  const assets = new PeerAssetHandlers(new RemoteAlbumRepository(), new RemoteAssetRepository(), shadowUsers, logger);
  const applier = createPeerSyncApplier(db, cursors, {} as any, albums, assets, notifier);
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });

  const peer = `p${randomUUID()}.notifier.example`;
  const ownerRemoteId = randomUUID();
  await insertShadowUser(db, { instance: peer, remoteId: ownerRemoteId, name: 'Bob' });
  const albumId = randomUUID();
  const { user: assetOwner } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: assetOwner.id });
  const { asset: second } = await ctx.newAsset({ ownerId: assetOwner.id });

  const albumLine = {
    type: 'album',
    ack: toAck('album', randomUUID()),
    data: {
      id: albumId,
      ownerId: ownerRemoteId,
      name: 'Trip',
      description: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      thumbnailAssetId: null,
      thumbnailAssetInstance: null,
      isActivityEnabled: true,
      order: AssetOrder.Desc,
    },
  };
  const memberLine = (userId: string) => ({
    type: 'member',
    data: { albumId, userId, instance: THIS, role: AlbumUserRole.Viewer },
    ack: toAck('member', randomUUID()),
  });
  const linkLine = (assetId: string) => ({
    type: 'link',
    data: { albumId, assetId, assetInstance: THIS },
    ack: toAck('link', randomUUID()),
  });

  const apply = (lines: unknown[]) => applier.apply(peer, Readable.from(lines));
  const newLocalUser = async () => {
    const { user } = await ctx.newUser();
    return user.id;
  };
  const localAlbumId = async () => (await new RemoteAlbumRepository().find(db, peer, albumId))!;

  return { emit, apply, albumLine, memberLine, linkLine, asset, second, newLocalUser, localAlbumId };
};

describe(PeerNotifier.name, () => {
  it('invites a local user and sends no update for links in the same response', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, newLocalUser, localAlbumId } = await setup();
    const userId = await newLocalUser();

    await apply([albumLine, memberLine(userId), linkLine(asset.id)]);

    const id = await localAlbumId();
    expect(emit).toHaveBeenCalledWith('AlbumInvite', { id, userId, senderName: 'Bob' });
    expect(emit).toHaveBeenCalledWith('AlbumUpdate', { id, userIds: [userId], recipientIds: [] });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('updates local members only for a later link', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, second, newLocalUser, localAlbumId } = await setup();
    const userId = await newLocalUser();
    await apply([albumLine, memberLine(userId), linkLine(asset.id)]);
    emit.mockClear();

    await apply([linkLine(second.id)]);

    expect(emit).toHaveBeenCalledExactlyOnceWith('AlbumUpdate', {
      id: await localAlbumId(),
      userIds: [userId],
      recipientIds: [userId],
    });
  });

  it('leaves a member invited in this response out of the recipients', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, second, newLocalUser, localAlbumId } = await setup();
    const earlier = await newLocalUser();
    const later = await newLocalUser();
    await apply([albumLine, memberLine(earlier), linkLine(asset.id)]);
    emit.mockClear();

    await apply([memberLine(later), linkLine(second.id)]);

    const id = await localAlbumId();
    expect(emit).toHaveBeenCalledWith('AlbumInvite', { id, userId: later, senderName: 'Bob' });
    const update = emit.mock.calls.find(([name]) => name === 'AlbumUpdate')![1];
    expect(update.recipientIds).toEqual([earlier]);
    expect(new Set(update.userIds)).toEqual(new Set([earlier, later]));
  });

  it('raises nothing for a repeated link or member line', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, newLocalUser } = await setup();
    const userId = await newLocalUser();
    await apply([albumLine, memberLine(userId), linkLine(asset.id)]);
    emit.mockClear();

    await apply([memberLine(userId), linkLine(asset.id)]);

    expect(emit).not.toHaveBeenCalled();
  });

  it('raises nothing when the batch fails', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, newLocalUser } = await setup();
    const userId = await newLocalUser();

    await expect(
      apply([albumLine, memberLine(userId), linkLine(asset.id), { type: 'nonsense', data: {} }]),
    ).rejects.toThrow();

    expect(emit).not.toHaveBeenCalled();
  });

  it('does not fail the pull when an event cannot be raised', async () => {
    const { emit, apply, albumLine, memberLine, newLocalUser } = await setup();
    emit.mockRejectedValue(new Error('queue down'));
    const userId = await newLocalUser();

    await expect(apply([albumLine, memberLine(userId)])).resolves.toBe(false);
  });
});
