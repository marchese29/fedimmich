import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { ReactionLevel, ReactionType } from 'src/dtos/activity.dto.js';
import { AlbumUserRole } from 'src/enum.js';
import { WriteRefusedException } from 'src/fedimmich/federation-api.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerActor } from 'src/fedimmich/peer-actor.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { ActivityService } from 'src/services/activity.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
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

/** Dan's album, shared with Bob of the peer, holding a photo of Dan's and one of Carol's on a third instance. */
const setup = async ({ isActivityEnabled = true }: { isActivityEnabled?: boolean } = {}) => {
  const { sut: activities, ctx } = newMediumService(ActivityService, {
    database: db,
    real: [AccessRepository, ActivityRepository, AlbumRepository, AlbumUserRepository, AssetRepository, UserRepository],
    mock: [LoggingRepository, ResourceRepository],
  });
  const sut = new PeerActivityService(
    db,
    new PeerActor(db, new ShadowUserRepository(db), new RemoteAlbumRepository(), LoggingRepository.create()),
    new ShadowUserRepository(db),
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    activities,
  );

  const bobId = randomUUID();
  const bob = await insertShadowUser(db, { instance: PEER, remoteId: bobId, name: 'Bob' });
  const { user: dan } = await ctx.newUser();
  const { asset: photo } = await ctx.newAsset({ ownerId: dan.id });
  const carol = await insertShadowUser(db, { instance: THIRD, name: 'Carol' });
  const { asset: remote } = await ctx.newAsset({
    ownerId: carol,
    originalPath: `fedimmich://${THIRD}/${randomUUID()}/original.jpg`,
  });
  const remoteId = await insertRemoteAssetRow(db, remote.id, THIRD);
  const { album } = await ctx.newAlbum({ ownerId: dan.id, albumName: 'Trip', isActivityEnabled }, [
    photo.id,
    remote.id,
  ]);
  await ctx.newAlbumUser({ albumId: album.id, userId: bob, role: AlbumUserRole.Editor });

  const danAuth = factory.auth({ user: dan });
  const bobAuth = factory.auth({ user: { id: bob } });
  const photoOrigin = { assetId: photo.id, assetInstance: THIS };
  const remoteOrigin = { assetId: remoteId, assetInstance: THIRD };

  return {
    sut,
    ctx,
    activities,
    album,
    dan,
    bob,
    bobId,
    photo,
    remote,
    danAuth,
    bobAuth,
    photoOrigin,
    remoteOrigin,
    danUser: { instance: THIS, userId: dan.id },
    bobUser: { instance: PEER, userId: bobId },
  };
};

const run = (sut: PeerActivityService, peer: string, albumId: string, userId: string) =>
  sut.statistics(peer, albumId, { userId });

describe(PeerActivityService.name, () => {
  describe('search', () => {
    it("answers Dan's and Bob's comments, named by instance and ID", async () => {
      const {
        sut,
        activities,
        album,
        danAuth,
        bobAuth,
        photo,
        remote,
        photoOrigin,
        remoteOrigin,
        bobId,
        dan,
        bobUser,
      } = await setup();
      await activities.create(danAuth, {
        albumId: album.id,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'a',
      });
      await activities.create(bobAuth, {
        albumId: album.id,
        assetId: remote.id,
        type: ReactionType.COMMENT,
        comment: 'b',
      });
      await activities.create(bobAuth, { albumId: album.id, type: ReactionType.LIKE });

      const { activities: found } = await sut.search(PEER, album.id, { userId: bobId });

      expect(found.map(({ comment, user, asset, type }) => ({ comment, user, asset, type }))).toEqual(
        expect.arrayContaining([
          {
            comment: 'a',
            user: { instance: THIS, userId: dan.id },
            asset: photoOrigin,
            type: ReactionType.COMMENT,
          },
          { comment: 'b', user: bobUser, asset: remoteOrigin, type: ReactionType.COMMENT },
          { comment: null, user: bobUser, asset: null, type: ReactionType.LIKE },
        ]),
      );
      expect(found).toHaveLength(3);
    });

    it('filters by asset, author, type and level', async () => {
      const { sut, activities, album, danAuth, bobAuth, photo, photoOrigin, bobId, dan, bobUser } = await setup();
      await activities.create(danAuth, {
        albumId: album.id,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'a',
      });
      await activities.create(bobAuth, { albumId: album.id, type: ReactionType.COMMENT, comment: 'b' });
      await activities.create(bobAuth, { albumId: album.id, assetId: photo.id, type: ReactionType.LIKE });
      const comments = async (filter: object) => {
        const { activities: found } = await sut.search(PEER, album.id, { userId: bobId, ...filter });
        return found.map(({ comment }) => comment ?? 'like').toSorted();
      };

      await expect(comments({ asset: photoOrigin })).resolves.toEqual(['a', 'like']);
      await expect(comments({ author: bobUser })).resolves.toEqual(['b', 'like']);
      await expect(comments({ author: { instance: THIS, userId: dan.id } })).resolves.toEqual(['a']);
      await expect(comments({ type: ReactionType.LIKE })).resolves.toEqual(['like']);
      await expect(comments({ level: ReactionLevel.ALBUM })).resolves.toEqual(['b']);
    });

    it('answers an empty list for an asset or an author this instance does not know', async () => {
      const { sut, activities, album, bobAuth, bobId } = await setup();
      await activities.create(bobAuth, { albumId: album.id, type: ReactionType.COMMENT, comment: 'b' });

      await expect(
        sut.search(PEER, album.id, { userId: bobId, asset: { assetId: randomUUID(), assetInstance: THIRD } }),
      ).resolves.toEqual({ activities: [] });
      await expect(
        sut.search(PEER, album.id, { userId: bobId, author: { userId: randomUUID(), instance: THIRD } }),
      ).resolves.toEqual({ activities: [] });
    });

    it("passes on Immich's refusal of a user who is not a member", async () => {
      const { sut, album } = await setup();
      const stranger = randomUUID();
      await insertShadowUser(db, { instance: PEER, remoteId: stranger, name: 'Eve' });

      await expect(sut.search(PEER, album.id, { userId: stranger })).rejects.toThrow(BadRequestException);
    });
  });

  describe('statistics', () => {
    it('counts for the album and for one photo', async () => {
      const { sut, activities, album, danAuth, bobAuth, photo, photoOrigin, bobId } = await setup();
      await activities.create(danAuth, {
        albumId: album.id,
        assetId: photo.id,
        type: ReactionType.COMMENT,
        comment: 'a',
      });
      await activities.create(bobAuth, { albumId: album.id, type: ReactionType.COMMENT, comment: 'b' });
      await activities.create(bobAuth, { albumId: album.id, assetId: photo.id, type: ReactionType.LIKE });

      await expect(sut.statistics(PEER, album.id, { userId: bobId })).resolves.toEqual({ comments: 2, likes: 1 });
      await expect(sut.statistics(PEER, album.id, { userId: bobId, asset: photoOrigin })).resolves.toEqual({
        comments: 1,
        likes: 1,
      });
    });

    it('answers zeros for an asset this instance does not know', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.statistics(PEER, album.id, { userId: bobId, asset: { assetId: randomUUID(), assetInstance: THIRD } }),
      ).resolves.toEqual({ comments: 0, likes: 0 });
    });
  });

  describe('create', () => {
    it('comments on the album', async () => {
      const { sut, album, bobId, bobUser } = await setup();

      const { duplicate, activity } = await sut.create(PEER, album.id, {
        userId: bobId,
        type: ReactionType.COMMENT,
        comment: 'Nice',
      });

      expect(duplicate).toBe(false);
      expect(activity).toMatchObject({ type: 'comment', comment: 'Nice', user: bobUser, asset: null });
      await expect(
        db.selectFrom('activity').select('comment').where('id', '=', activity.id).execute(),
      ).resolves.toEqual([{ comment: 'Nice' }]);
    });

    it('comments on a remote photo', async () => {
      const { sut, album, bobId, remoteOrigin, remote } = await setup();

      const { activity } = await sut.create(PEER, album.id, {
        userId: bobId,
        type: ReactionType.COMMENT,
        comment: 'Nice',
        asset: remoteOrigin,
      });

      expect(activity.asset).toEqual(remoteOrigin);
      await expect(
        db.selectFrom('activity').select('assetId').where('id', '=', activity.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual({ assetId: remote.id });
    });

    it('likes, and answers a second like as a duplicate', async () => {
      const { sut, album, bobId, photoOrigin } = await setup();
      const like = { userId: bobId, type: ReactionType.LIKE, asset: photoOrigin };

      const first = await sut.create(PEER, album.id, like);
      const second = await sut.create(PEER, album.id, like);

      expect(first.duplicate).toBe(false);
      expect(second).toMatchObject({ duplicate: true, activity: { id: first.activity.id } });
    });

    it("passes on Immich's refusal when the activity switch is off", async () => {
      const { sut, album, bobId } = await setup({ isActivityEnabled: false });

      await expect(
        sut.create(PEER, album.id, { userId: bobId, type: ReactionType.COMMENT, comment: 'Nice' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('refuses an asset this instance does not know', async () => {
      const { sut, album, bobId } = await setup();

      await expect(
        sut.create(PEER, album.id, {
          userId: bobId,
          type: ReactionType.LIKE,
          asset: { assetId: randomUUID(), assetInstance: THIRD },
        }),
      ).rejects.toThrow(WriteRefusedException);
      await expect(db.selectFrom('activity').select('id').where('albumId', '=', album.id).execute()).resolves.toEqual(
        [],
      );
    });
  });

  describe('delete', () => {
    it('lets Bob delete his own comment', async () => {
      const { sut, activities, album, bobAuth, bobId } = await setup();
      const { value } = await activities.create(bobAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'b',
      });

      await sut.delete(PEER, album.id, value.id, { userId: bobId });

      await expect(db.selectFrom('activity').select('id').where('id', '=', value.id).execute()).resolves.toEqual([]);
    });

    it("does not let Bob delete Dan's comment", async () => {
      const { sut, activities, album, danAuth, bobId } = await setup();
      const { value } = await activities.create(danAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'a',
      });

      await expect(sut.delete(PEER, album.id, value.id, { userId: bobId })).rejects.toThrow(BadRequestException);
      await expect(db.selectFrom('activity').select('id').where('id', '=', value.id).execute()).resolves.toHaveLength(
        1,
      );
    });

    it("refuses a comment of another album, though Bob's shadow user owns that album", async () => {
      const { sut, ctx, album, bob, bobId, dan } = await setup();
      const { album: copy } = await ctx.newAlbum({ ownerId: bob, albumName: 'Copy' });
      const { id } = await db
        .insertInto('activity')
        .values({ albumId: copy.id, userId: dan.id, comment: 'a', isLiked: false })
        .returning('id')
        .executeTakeFirstOrThrow();

      await expect(sut.delete(PEER, album.id, id, { userId: bobId })).rejects.toThrow(WriteRefusedException);
      await expect(db.selectFrom('activity').select('id').where('id', '=', id).execute()).resolves.toHaveLength(1);
    });

    it('refuses an ID that is not a UUID', async () => {
      const { sut, album, bobId } = await setup();

      await expect(sut.delete(PEER, album.id, 'nope', { userId: bobId })).rejects.toThrow(WriteRefusedException);
    });
  });

  describe('the shared checks', () => {
    it('refuses a user of another instance than the caller', async () => {
      const { sut, album, bobId } = await setup();

      await expect(run(sut, THIRD, album.id, bobId)).rejects.toThrow(WriteRefusedException);
    });

    it('refuses a deleted user', async () => {
      const { sut, album, bob, bobId } = await setup();
      await db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', bob).execute();

      await expect(run(sut, PEER, album.id, bobId)).rejects.toThrow(WriteRefusedException);
    });

    it('refuses an album this instance holds a copy of', async () => {
      const { sut, album, bobId } = await setup();
      await db
        .withTables<{ fedimmich_remote_album: { albumId: string; home: string; remoteId: string } }>()
        .insertInto('fedimmich_remote_album')
        .values({ albumId: album.id, home: THIRD, remoteId: randomUUID() })
        .execute();

      await expect(run(sut, PEER, album.id, bobId)).rejects.toThrow(WriteRefusedException);
    });
  });
});
