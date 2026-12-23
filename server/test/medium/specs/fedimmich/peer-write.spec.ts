import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumUserRole, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { AlbumInviterRepository } from 'src/fedimmich/album-inviter.repository.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { PeerActor } from 'src/fedimmich/peer-actor.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { NullPeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { Tables } from 'src/fedimmich/peer-sync-base.js';
import { AssetLine } from 'src/fedimmich/peer-sync-payload.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { RoutedAlbumService } from 'src/fedimmich/routed-album.service.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertRemoteAssetRow, insertShadowUser } from 'test/utils.js';

const THIS = 'a.example';
const PEER = 'b.example';
const THIRD = 'c.example';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', THIS);
});

/** A line for a photo of `ownerId` on the peer, with paths at the peer. */
const photoLine = (ownerId: string, overrides: Partial<AssetLine> = {}): AssetLine => {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    ownerId,
    ownerInstance: PEER,
    type: AssetType.Image,
    originalPath: `fedimmich://${PEER}/${id}/original.jpg`,
    originalFileName: 'beach.jpg',
    checksum: randomBytes(20).toString('base64'),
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
    files: [],
    exif: null,
    edits: [],
    ...overrides,
  };
};

/** The remote asset rows of lines, whichever instance they name. */
const storedOf = (...lines: AssetLine[]) =>
  db
    .withTables<{ fedimmich_remote_asset: { assetId: string; instance: string; remoteId: string } }>()
    .selectFrom('fedimmich_remote_asset')
    .select('assetId')
    .where(
      'remoteId',
      'in',
      lines.map(({ id }) => id),
    )
    .execute();

const localIdOf = async (line: AssetLine) => {
  const [stored] = await storedOf(line);
  return stored?.assetId;
};

const originOf = ({ id }: AssetLine) => ({ assetId: id, assetInstance: PEER });

/** Dan's album, shared with Bob of the peer, holding a photo of Dan's and one of Carol's on a third instance. */
const setup = async (role = AlbumUserRole.Editor) => {
  const { sut: albums, ctx } = newMediumService(RoutedAlbumService, {
    database: db,
    real: [AccessRepository, AlbumRepository, AlbumUserRepository, AssetRepository, UserRepository],
    mock: [EventRepository, LoggingRepository, ResourceRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  Object.assign(albums, {
    albumAssetRepository: new AlbumAssetRepository(db),
    albumInviterRepository: new AlbumInviterRepository(db),
    albumWriteRouter: new AlbumWriteRouter(
      db,
      new RemoteAlbumRepository(),
      {} as PeerClient,
      LoggingRepository.create(),
    ),
    shadowUserRepository: new ShadowUserRepository(db),
  });
  const sut = new PeerWriteService(
    db,
    new PeerActor(db, new ShadowUserRepository(db), new RemoteAlbumRepository(), LoggingRepository.create()),
    new ShadowUserRepository(db),
    new RemoteAssetRepository(),
    albums,
    new AccessRepository(db),
    new PeerAssetHandlers(
      new RemoteAlbumRepository(),
      new RemoteAssetRepository(),
      new ShadowUserRepository(db),
      LoggingRepository.create(),
    ),
    new NullPeerEffectRunner(),
  );

  const bobId = randomUUID();
  const bob = await insertShadowUser(db, { instance: PEER, remoteId: bobId, name: 'Bob' });
  const carolId = randomUUID();
  const carol = await insertShadowUser(db, { instance: THIRD, remoteId: carolId, name: 'Carol' });
  const { user: dan } = await ctx.newUser();
  const { asset: photo } = await ctx.newAsset({ ownerId: dan.id });
  const { asset: remote } = await ctx.newAsset({
    ownerId: carol,
    originalPath: `fedimmich://${THIRD}/${randomUUID()}/original.jpg`,
  });
  const remoteId = await insertRemoteAssetRow(db, remote.id, THIRD);
  const { album } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip' }, [photo.id, remote.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: bob, role });

  const read = () =>
    db
      .selectFrom('album')
      .select(['albumName', 'description', 'isActivityEnabled', 'order', 'albumThumbnailAssetId'])
      .where('id', '=', album.id)
      .executeTakeFirstOrThrow();

  const assetIds = async () => {
    const rows = await db.selectFrom('album_asset').select('assetId').where('albumId', '=', album.id).execute();
    return rows.map(({ assetId }) => assetId).toSorted();
  };
  const roles = async () => {
    const rows = await db.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', album.id).execute();
    return Object.fromEntries(rows.map(({ userId, role }) => [userId, role]));
  };
  const addCarol = (value = AlbumUserRole.Viewer) =>
    ctx.newAlbumUser({ albumId: album.id, userId: carol, role: value });

  return {
    sut,
    ctx,
    album,
    dan,
    bob,
    bobId,
    carol,
    carolId,
    photo,
    remote,
    remoteId,
    read,
    assetIds,
    roles,
    addCarol,
  };
};

describe(PeerWriteService.name, () => {
  describe('updateAlbum', () => {
    it("changes the album as the peer's user", async () => {
      const { sut, album, bobId, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        name: 'Holiday',
        description: 'Summer',
        order: AssetOrder.Asc,
        isActivityEnabled: false,
      });

      await expect(read()).resolves.toMatchObject({
        albumName: 'Holiday',
        description: 'Summer',
        order: 'asc',
        isActivityEnabled: false,
      });
    });

    it("passes on Immich's refusal of a viewer", async () => {
      const { sut, album, bobId, read } = await setup(AlbumUserRole.Viewer);

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses a user of another instance than the caller', async () => {
      const { sut, album, bobId, read } = await setup();

      await expect(sut.updateAlbum(THIRD, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it("refuses a local user's ID", async () => {
      const { sut, album, dan, read } = await setup();

      await expect(sut.updateAlbum(PEER, album.id, { userId: dan.id, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses a deleted user', async () => {
      const { sut, album, bob, bobId, read } = await setup();
      await db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', bob).execute();

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('refuses an album this instance holds a copy of', async () => {
      const { sut, album, bobId, read } = await setup();
      await db
        .withTables<{ fedimmich_remote_album: { albumId: string; home: string; remoteId: string } }>()
        .insertInto('fedimmich_remote_album')
        .values({ albumId: album.id, home: THIRD, remoteId: randomUUID() })
        .execute();

      await expect(sut.updateAlbum(PEER, album.id, { userId: bobId, name: 'Holiday' })).rejects.toThrow(
        WriteRefusedException,
      );
      await expect(read()).resolves.toMatchObject({ albumName: 'Trip' });
    });

    it('sets a local asset as the cover', async () => {
      const { sut, album, bobId, photo, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        thumbnailAssetId: photo.id,
        thumbnailAssetInstance: THIS,
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: photo.id });
    });

    it('sets a remote asset as the cover', async () => {
      const { sut, album, bobId, remote, remoteId, read } = await setup();

      await sut.updateAlbum(PEER, album.id, {
        userId: bobId,
        thumbnailAssetId: remoteId,
        thumbnailAssetInstance: THIRD,
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: remote.id });
    });

    it('refuses a cover that is not known', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.updateAlbum(PEER, album.id, {
          userId: bobId,
          thumbnailAssetId: randomUUID(),
          thumbnailAssetInstance: THIRD,
        }),
      ).rejects.toThrow(WriteRefusedException);
    });

    it("passes on Immich's refusal of a cover outside the album", async () => {
      const { sut, ctx, album, dan, bobId } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: dan.id });

      await expect(
        sut.updateAlbum(PEER, album.id, { userId: bobId, thumbnailAssetId: asset.id, thumbnailAssetInstance: THIS }),
      ).rejects.toThrow(new BadRequestException('Invalid album thumbnail'));
    });
  });

  describe('removeAlbumAssets', () => {
    it("removes a local asset and another instance's", async () => {
      const { sut, album, bobId, photo, remoteId, assetIds } = await setup();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [
          { assetId: photo.id, assetInstance: THIS },
          { assetId: remoteId, assetInstance: THIRD },
        ],
      });

      await expect(assetIds()).resolves.toEqual([]);
    });

    it('skips an asset not known', async () => {
      const { sut, album, bobId, photo, remote, assetIds } = await setup();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [
          { assetId: randomUUID(), assetInstance: THIRD },
          { assetId: photo.id, assetInstance: THIS },
        ],
      });

      await expect(assetIds()).resolves.toEqual([remote.id]);
    });

    it('refuses a viewer even when no asset named is known', async () => {
      const { sut, album, bobId } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.removeAlbumAssets(PEER, album.id, {
          userId: bobId,
          assets: [{ assetId: randomUUID(), assetInstance: THIRD }],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('picks another cover when the cover is removed', async () => {
      const { sut, album, bobId, photo, remote, read } = await setup();
      await db.updateTable('album').set({ albumThumbnailAssetId: photo.id }).where('id', '=', album.id).execute();

      await sut.removeAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [{ assetId: photo.id, assetInstance: THIS }],
      });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: remote.id });
    });

    it("passes on Immich's refusal of a viewer", async () => {
      const { sut, album, bobId, photo, assetIds } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.removeAlbumAssets(PEER, album.id, { userId: bobId, assets: [{ assetId: photo.id, assetInstance: THIS }] }),
      ).rejects.toThrow(BadRequestException);
      await expect(assetIds()).resolves.toHaveLength(2);
    });
  });

  describe('addAlbumMembers', () => {
    beforeEach(() => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${PEER},${THIRD}`);
    });

    it('lets an editor add a user of the peer, a user of a third instance and a local user, each with the role asked', async () => {
      const { sut, ctx, album, bobId, carol, carolId, roles } = await setup();
      const erinId = randomUUID();
      const erin = await insertShadowUser(db, { instance: PEER, remoteId: erinId, name: 'Erin' });
      const { user } = await ctx.newUser();
      const local = user.id;

      await sut.addAlbumMembers(PEER, album.id, {
        userId: bobId,
        members: [
          { userId: erinId, instance: PEER, role: AlbumUserRole.Viewer },
          { userId: carolId, instance: THIRD, role: AlbumUserRole.Editor },
          { userId: local, instance: THIS, role: AlbumUserRole.Viewer },
        ],
      });

      await expect(roles()).resolves.toMatchObject({
        [erin]: AlbumUserRole.Viewer,
        [carol]: AlbumUserRole.Editor,
        [local]: AlbumUserRole.Viewer,
      });
    });

    it("raises AlbumInvite for each added member with the acting user's name as sender", async () => {
      const { sut, ctx, album, bobId, carolId, carol } = await setup();
      const { user } = await ctx.newUser();
      const local = user.id;

      await sut.addAlbumMembers(PEER, album.id, {
        userId: bobId,
        members: [
          { userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer },
          { userId: local, instance: THIS, role: AlbumUserRole.Viewer },
        ],
      });

      const { emit } = ctx.getMock(EventRepository);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith('AlbumInvite', { id: album.id, userId: carol, senderName: 'Bob' });
      expect(emit).toHaveBeenCalledWith('AlbumInvite', { id: album.id, userId: local, senderName: 'Bob' });
    });

    it("records the peer's user as the inviter of each added member", async () => {
      const { sut, ctx, album, bob, bobId, carol, carolId } = await setup();
      const { user } = await ctx.newUser();

      await sut.addAlbumMembers(PEER, album.id, {
        userId: bobId,
        members: [
          { userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer },
          { userId: user.id, instance: THIS, role: AlbumUserRole.Viewer },
        ],
      });

      const rows = await db
        .withTables<Pick<Tables, 'fedimmich_album_inviter'>>()
        .selectFrom('fedimmich_album_inviter')
        .select(['userId', 'inviterId'])
        .where('albumId', '=', album.id)
        .execute();
      expect(rows.toSorted((a, b) => a.userId.localeCompare(b.userId))).toEqual(
        [
          { userId: carol, inviterId: bob },
          { userId: user.id, inviterId: bob },
        ].toSorted((a, b) => a.userId.localeCompare(b.userId)),
      );
    });

    it('skips a member who is already in the album, and leaves their role', async () => {
      const { sut, ctx, album, bobId, carolId, roles, carol, addCarol } = await setup();
      await addCarol(AlbumUserRole.Viewer);
      ctx.getMock(EventRepository).emit.mockClear();

      await sut.addAlbumMembers(PEER, album.id, {
        userId: bobId,
        members: [{ userId: carolId, instance: THIRD, role: AlbumUserRole.Editor }],
      });

      await expect(roles()).resolves.toHaveProperty(carol, AlbumUserRole.Viewer);
      expect(ctx.getMock(EventRepository).emit).not.toHaveBeenCalled();
    });

    it('does not let a viewer add a member', async () => {
      const { sut, album, bobId, carol, carolId, roles } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: bobId,
          members: [{ userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer }],
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(roles()).resolves.not.toHaveProperty(carol);
    });

    it("answers a viewer with Immich's refusal even when a member named is not known", async () => {
      const { sut, album, bobId } = await setup(AlbumUserRole.Viewer);

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: bobId,
          members: [{ userId: randomUUID(), instance: THIRD, role: AlbumUserRole.Viewer }],
        }),
      ).rejects.toThrow(new BadRequestException('Not found or no album.share access'));
    });

    it('refuses a member that is not known, and adds nobody', async () => {
      const { sut, album, bobId, carol, carolId, roles } = await setup();

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: bobId,
          members: [
            { userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer },
            { userId: randomUUID(), instance: THIRD, role: AlbumUserRole.Viewer },
          ],
        }),
      ).rejects.toThrow(WriteRefusedException);

      await expect(roles()).resolves.not.toHaveProperty(carol);
    });

    it('refuses a deleted user as not known', async () => {
      const { sut, album, bobId, carol, carolId, roles } = await setup();
      await db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', carol).execute();

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: bobId,
          members: [{ userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer }],
        }),
      ).rejects.toThrow(WriteRefusedException);

      await expect(roles()).resolves.not.toHaveProperty(carol);
    });

    it('refuses a member whose instance is off the list, and adds nobody', async () => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', PEER);
      const { sut, ctx, album, bobId, carol, carolId, roles } = await setup();
      const { user } = await ctx.newUser();
      const local = user.id;

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: bobId,
          members: [
            { userId: local, instance: THIS, role: AlbumUserRole.Viewer },
            { userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer },
          ],
        }),
      ).rejects.toThrow(new BadRequestException('Cannot share with a user of a server that is not trusted'));

      const added = await roles();
      expect(added).not.toHaveProperty(carol);
      expect(added).not.toHaveProperty(local);
    });

    it('refuses a user of another instance than the caller as the acting user', async () => {
      const { sut, album, carolId } = await setup();

      await expect(
        sut.addAlbumMembers(PEER, album.id, {
          userId: carolId,
          members: [{ userId: carolId, instance: THIRD, role: AlbumUserRole.Viewer }],
        }),
      ).rejects.toThrow(WriteRefusedException);
    });

    it('adds 100 members in one call', async () => {
      const { sut, album, bobId, roles } = await setup();
      const members = Array.from({ length: 100 }, (_, i) => ({
        userId: randomUUID(),
        instance: THIRD,
        role: AlbumUserRole.Viewer,
        name: `Member ${i}`,
      }));
      for (const { userId, name } of members) {
        await insertShadowUser(db, { instance: THIRD, remoteId: userId, name });
      }

      await sut.addAlbumMembers(PEER, album.id, {
        userId: bobId,
        members: members.map(({ userId, instance, role }) => ({ userId, instance, role })),
      });

      expect(Object.keys(await roles())).toHaveLength(102);
    });
  });

  describe('removeAlbumMember', () => {
    it('lets a user leave', async () => {
      const { sut, album, bob, bobId, roles } = await setup(AlbumUserRole.Viewer);

      await sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: bobId, instance: PEER } });

      await expect(roles()).resolves.not.toHaveProperty(bob);
    });

    it('lets an editor remove a member of a third instance', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup();
      await addCarol();

      await sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: carolId, instance: THIRD } });

      await expect(roles()).resolves.not.toHaveProperty(carol);
    });

    it('does not let a viewer remove a member', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup(AlbumUserRole.Viewer);
      await addCarol();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: carolId, instance: THIRD } }),
      ).rejects.toThrow(BadRequestException);
      await expect(roles()).resolves.toHaveProperty(carol);
    });

    it('does not remove the owner', async () => {
      const { sut, album, dan, bobId, roles } = await setup();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: dan.id, instance: THIS } }),
      ).rejects.toThrow(new BadRequestException('Cannot remove the last album owner'));
      await expect(roles()).resolves.toHaveProperty(dan.id, AlbumUserRole.Owner);
    });

    it('refuses a member that is not known', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.removeAlbumMember(PEER, album.id, { userId: bobId, member: { userId: randomUUID(), instance: THIRD } }),
      ).rejects.toThrow(WriteRefusedException);
    });
  });

  describe('updateAlbumMember', () => {
    it("lets an editor change a member's role", async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup();
      await addCarol();

      await sut.updateAlbumMember(PEER, album.id, {
        userId: bobId,
        member: { userId: carolId, instance: THIRD },
        role: AlbumUserRole.Editor,
      });

      await expect(roles()).resolves.toHaveProperty(carol, AlbumUserRole.Editor);
    });

    it('does not let a viewer change a role', async () => {
      const { sut, album, bobId, carol, carolId, roles, addCarol } = await setup(AlbumUserRole.Viewer);
      await addCarol();

      await expect(
        sut.updateAlbumMember(PEER, album.id, {
          userId: bobId,
          member: { userId: carolId, instance: THIRD },
          role: AlbumUserRole.Editor,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(roles()).resolves.toHaveProperty(carol, AlbumUserRole.Viewer);
    });

    it("does not change the owner's role", async () => {
      const { sut, album, dan, bobId, roles } = await setup();

      await expect(
        sut.updateAlbumMember(PEER, album.id, {
          userId: bobId,
          member: { userId: dan.id, instance: THIS },
          role: AlbumUserRole.Viewer,
        }),
      ).rejects.toThrow(new BadRequestException('User is owner'));
      await expect(roles()).resolves.toHaveProperty(dan.id, AlbumUserRole.Owner);
    });
  });

  describe('addAlbumAssets', () => {
    it("adds Bob's new photo as an asset of his shadow user", async () => {
      const { sut, album, bob, bobId, assetIds } = await setup();
      const line = photoLine(bobId);

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [originOf(line)],
        lines: [line],
      });

      expect(answer).toEqual({ results: [{ success: true }] });
      const localId = await localIdOf(line);
      expect(localId).toBeDefined();
      const row = await db.selectFrom('asset').select('ownerId').where('id', '=', localId!).executeTakeFirstOrThrow();
      expect(row.ownerId).toBe(bob);
      await expect(assetIds()).resolves.toContain(localId);
    });

    it('links a live photo and names its video', async () => {
      const { sut, album, bobId, assetIds } = await setup();
      const video = photoLine(bobId, { type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const still = photoLine(bobId, { livePhotoVideoId: video.id });

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [originOf(still)],
        lines: [video, still],
      });

      expect(answer).toEqual({ results: [{ success: true }] });
      const videoId = await localIdOf(video);
      const stillId = await localIdOf(still);
      expect(videoId).toBeDefined();
      const row = await db
        .selectFrom('asset')
        .select('livePhotoVideoId')
        .where('id', '=', stillId!)
        .executeTakeFirstOrThrow();
      expect(row.livePhotoVideoId).toBe(videoId);
      const linked = await assetIds();
      expect(linked).toContain(stillId);
      expect(linked).not.toContain(videoId);
    });

    it('answers not_found for a second asset with the checksum of one already known', async () => {
      const { sut, album, bobId } = await setup();
      const first = photoLine(bobId);
      await sut.addAlbumAssets(PEER, album.id, { userId: bobId, assets: [originOf(first)], lines: [first] });
      const same = photoLine(bobId, { checksum: first.checksum });
      const other = photoLine(bobId);

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [originOf(same), originOf(other)],
        lines: [same, other],
      });

      expect(answer).toEqual({ results: [{ success: false, error: BulkIdErrorReason.NOT_FOUND }, { success: true }] });
    });

    it('answers duplicate for a photo already in the album', async () => {
      const { sut, album, bobId } = await setup();
      const line = photoLine(bobId);
      const write = { userId: bobId, assets: [originOf(line)], lines: [line] };
      await sut.addAlbumAssets(PEER, album.id, write);

      const answer = await sut.addAlbumAssets(PEER, album.id, write);

      expect(answer).toEqual({ results: [{ success: false, error: BulkIdErrorReason.DUPLICATE }] });
    });

    it("adds a photo of Dan's that Bob sees in another album, with no line", async () => {
      const { sut, ctx, album, dan, bob, bobId, assetIds } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: dan.id });
      const { album: other } = await ctx.newAlbum({ ownerId: dan.id }, [asset.id]);
      await ctx.newAlbumUser({ albumId: other.id, userId: bob, role: AlbumUserRole.Viewer });

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [{ assetId: asset.id, assetInstance: THIS }],
        lines: [],
      });

      expect(answer).toEqual({ results: [{ success: true }] });
      await expect(assetIds()).resolves.toContain(asset.id);
    });

    it("answers no_permission for a third user's photo when its owner is not in the album", async () => {
      const { sut, ctx, album, dan, bob, bobId, carol, assetIds } = await setup();
      const { asset } = await ctx.newAsset({ ownerId: carol });
      const { album: other } = await ctx.newAlbum({ ownerId: dan.id }, [asset.id]);
      await ctx.newAlbumUser({ albumId: other.id, userId: bob, role: AlbumUserRole.Viewer });

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [{ assetId: asset.id, assetInstance: THIS }],
        lines: [],
      });

      expect(answer).toEqual({ results: [{ success: false, error: BulkIdErrorReason.NO_PERMISSION }] });
      await expect(assetIds()).resolves.not.toContain(asset.id);
    });

    it('answers not_found for a ref with no line and no row', async () => {
      const { sut, album, bobId } = await setup();

      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: [{ assetId: randomUUID(), assetInstance: PEER }],
        lines: [],
      });

      expect(answer).toEqual({ results: [{ success: false, error: BulkIdErrorReason.NOT_FOUND }] });
    });

    it("passes on Immich's refusal of a viewer and stores nothing", async () => {
      const { sut, album, bobId } = await setup(AlbumUserRole.Viewer);
      const line = photoLine(bobId);

      await expect(
        sut.addAlbumAssets(PEER, album.id, { userId: bobId, assets: [originOf(line)], lines: [line] }),
      ).rejects.toThrow(BadRequestException);
      await expect(storedOf(line)).resolves.toEqual([]);
    });

    it.each([
      ['another user of the peer', { ownerId: randomUUID() }],
      ['another instance', { ownerInstance: THIRD }],
    ])('refuses the whole write when a line is owned by %s', async (_, overrides) => {
      const { sut, album, bobId, assetIds } = await setup();
      const own = photoLine(bobId);
      const foreign = photoLine(bobId, overrides);

      await expect(
        sut.addAlbumAssets(PEER, album.id, {
          userId: bobId,
          assets: [originOf(own), originOf(foreign)],
          lines: [own, foreign],
        }),
      ).rejects.toThrow(WriteRefusedException);
      await expect(storedOf(own, foreign)).resolves.toEqual([]);
      await expect(assetIds()).resolves.toHaveLength(2);
    });

    it('sets the cover when the album had none', async () => {
      const { sut, album, bobId, read } = await setup();
      await db.updateTable('album').set({ albumThumbnailAssetId: null }).where('id', '=', album.id).execute();
      const line = photoLine(bobId);

      await sut.addAlbumAssets(PEER, album.id, { userId: bobId, assets: [originOf(line)], lines: [line] });

      await expect(read()).resolves.toMatchObject({ albumThumbnailAssetId: await localIdOf(line) });
    });

    it('adds 250 assets in one call', async () => {
      const { sut, album, bobId, assetIds } = await setup();
      const lines = Array.from({ length: 250 }, () => photoLine(bobId));

      const start = performance.now();
      const answer = await sut.addAlbumAssets(PEER, album.id, {
        userId: bobId,
        assets: lines.map((line) => originOf(line)),
        lines,
      });
      const elapsed = Math.round(performance.now() - start);

      console.info(`addAlbumAssets of 250 assets took ${elapsed} ms`);
      expect(answer.results).toHaveLength(250);
      expect(answer.results.every(({ success }) => success)).toBe(true);
      await expect(assetIds()).resolves.toHaveLength(252);
    });
  });
});
