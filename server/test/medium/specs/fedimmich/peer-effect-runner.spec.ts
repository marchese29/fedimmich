import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { createPeerSyncApplier } from 'src/fedimmich/create-peer-sync-applier.js';
import type { RemoteFetcher } from 'src/fedimmich/fetch.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { PeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { AssetLine, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { PostgresRemoteContentCacheIndex } from 'src/fedimmich/postgres-remote-content-cache-index.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { Resolver } from 'src/fedimmich/resolver.js';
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

const setup = async (stubResolver?: Pick<Resolver, 'evict'>) => {
  const logger = LoggingRepository.create();
  const emit = vi.fn().mockResolvedValue(true);
  const cursors = new PeerCursorRepository(db);
  const shadowUsers = new ShadowUserRepository(db);
  const index = new PostgresRemoteContentCacheIndex(db);
  const fetcher = {} as RemoteFetcher;
  const cache = new RemoteContentCache({
    dir: await mkdtemp(join(tmpdir(), 'peer-effect-runner-')),
    index,
    fetcher,
    maxBytes: 1024 * 1024,
    logger,
  });
  const resolver = (stubResolver as Resolver | undefined) ?? new Resolver(cache, fetcher);
  const effects = new PeerEffectRunner(
    new AlbumRepository(db),
    shadowUsers,
    { emit } as unknown as EventRepository,
    resolver,
    logger,
  );
  const albums = new PeerAlbumHandlers(new RemoteAlbumRepository(), new RemoteAssetRepository(), shadowUsers, logger);
  const assets = new PeerAssetHandlers(new RemoteAlbumRepository(), new RemoteAssetRepository(), shadowUsers, logger);
  const applier = createPeerSyncApplier(db, cursors, {} as any, albums, assets, effects);
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });

  const peer = `p${randomUUID()}.effects.example`;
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
  const memberLine = (userId: string, inviter?: { id: string; instance: string }) => ({
    type: 'member',
    data: {
      albumId,
      userId,
      instance: THIS,
      role: AlbumUserRole.Viewer,
      inviterId: inviter?.id ?? null,
      inviterInstance: inviter?.instance ?? null,
    },
    ack: toAck('member', randomUUID()),
  });
  const newMemberOnPeer = async (name: string) => {
    const remoteId = randomUUID();
    await insertShadowUser(db, { instance: peer, remoteId, name });
    const line = {
      type: 'member',
      data: {
        albumId,
        userId: remoteId,
        instance: peer,
        role: AlbumUserRole.Editor,
        inviterId: null,
        inviterInstance: null,
      },
      ack: toAck('member', randomUUID()),
    };
    return { line, inviter: { id: remoteId, instance: peer } };
  };
  const linkLine = (assetId: string) => ({
    type: 'link',
    data: { albumId, assetId, assetInstance: THIS },
    ack: toAck('link', randomUUID()),
  });

  const remoteAssetId = randomUUID();
  const assetChecksum = Buffer.from(randomUUID()).subarray(0, 20).toString('base64');
  const fileAt = (type: AssetFileType, name: string) => ({
    type,
    isEdited: false,
    isProgressive: false,
    isTransparent: false,
    path: `fedimmich://${peer}/${remoteAssetId}/${name}`,
  });
  const assetLine = (files: AssetLine['files']) => {
    const data: AssetLine = {
      id: remoteAssetId,
      ownerId: ownerRemoteId,
      ownerInstance: peer,
      type: AssetType.Image,
      originalPath: `fedimmich://${peer}/${remoteAssetId}/original.jpg`,
      originalFileName: 'beach.jpg',
      checksum: assetChecksum,
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
      thumbhash: null,
      fileCreatedAt: '2026-01-01T00:00:00.000Z',
      fileModifiedAt: '2026-01-02T00:00:00.000Z',
      localDateTime: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-03T00:00:00.000Z',
      duration: null,
      width: 10,
      height: 20,
      visibility: AssetVisibility.Timeline,
      deletedAt: null,
      livePhotoVideoId: null,
      isEdited: false,
      files,
      exif: null,
      edits: [],
    };
    return { type: 'asset', data, ack: toAck('assetCreate', randomUUID()) };
  };

  const apply = (lines: unknown[]) => applier.apply(peer, Readable.from(lines));
  const newLocalUser = async () => {
    const { user } = await ctx.newUser();
    return user.id;
  };
  const localAlbumId = async () => (await new RemoteAlbumRepository().find(db, peer, albumId))!.id;

  return {
    emit,
    apply,
    albumLine,
    memberLine,
    newMemberOnPeer,
    linkLine,
    asset,
    second,
    newLocalUser,
    localAlbumId,
    index,
    fileAt,
    assetLine,
  };
};

describe(PeerEffectRunner.name, () => {
  it('invites a local user and sends no update for links in the same response', async () => {
    const { emit, apply, albumLine, memberLine, linkLine, asset, newLocalUser, localAlbumId } = await setup();
    const userId = await newLocalUser();

    await apply([albumLine, memberLine(userId), linkLine(asset.id)]);

    const id = await localAlbumId();
    expect(emit).toHaveBeenCalledWith('AlbumInvite', { id, userId, senderName: 'Bob' });
    expect(emit).toHaveBeenCalledWith('AlbumUpdate', { id, userIds: [userId], recipientIds: [] });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('names the inviter in the invite when the inviter is a member', async () => {
    const { emit, apply, albumLine, memberLine, newMemberOnPeer, newLocalUser, localAlbumId } = await setup();
    const userId = await newLocalUser();
    const erin = await newMemberOnPeer('Erin');

    await apply([albumLine, erin.line, memberLine(userId, erin.inviter)]);

    expect(emit).toHaveBeenCalledWith('AlbumInvite', { id: await localAlbumId(), userId, senderName: 'Erin' });
  });

  it('names the owner in the invite when the inviter is not a member of the album', async () => {
    const { emit, apply, albumLine, memberLine, newMemberOnPeer, newLocalUser, localAlbumId } = await setup();
    const userId = await newLocalUser();
    const erin = await newMemberOnPeer('Erin');

    await apply([albumLine, memberLine(userId, erin.inviter)]);

    expect(emit).toHaveBeenCalledWith('AlbumInvite', { id: await localAlbumId(), userId, senderName: 'Bob' });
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

  it('evicts the old URI of a renamed file once the batch commits', async () => {
    const { apply, index, fileAt, assetLine } = await setup();
    const old = fileAt(AssetFileType.Preview, 'preview-1796500000000.jpg');
    await apply([assetLine([old])]);
    const id = randomUUID();
    await index.claim(id, old.path);
    await index.markReady(old.path, id, 10);

    await apply([assetLine([fileAt(AssetFileType.Preview, 'preview-1796500000001.jpg')])]);

    await expect(index.find(old.path)).resolves.toBeUndefined();
  });

  it('does not fail the pull when a path cannot be evicted, and evicts the others', async () => {
    const evict = vi.fn().mockRejectedValueOnce(new Error('disk gone')).mockResolvedValue(undefined);
    const { apply, fileAt, assetLine } = await setup({ evict });
    const files = [
      fileAt(AssetFileType.Preview, 'preview-1796500000000.jpg'),
      fileAt(AssetFileType.Thumbnail, 'thumbnail-1796500000000.webp'),
    ];
    await apply([assetLine(files)]);

    await expect(apply([assetLine([])])).resolves.toBe(false);

    expect(evict).toHaveBeenCalledTimes(2);
    expect(new Set(evict.mock.calls.map(([path]) => path))).toEqual(new Set(files.map(({ path }) => path)));
  });
});
