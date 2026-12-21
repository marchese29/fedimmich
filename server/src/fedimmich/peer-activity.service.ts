import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { ActivityResponseDto } from 'src/dtos/activity.dto.js';
import {
  ActivityCreate,
  ActivityCreateAnswer,
  ActivityDelete,
  ActivitySearch,
  ActivitySearchAnswer,
  ActivityStatistics,
  ActivityStatisticsAnswer,
  PeerActivity,
} from 'src/fedimmich/peer-activity.js';
import { PeerActor } from 'src/fedimmich/peer-actor.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { AssetOrigin, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { DB } from 'src/schema/index.js';
import { ActivityService } from 'src/services/activity.service.js';

/** How many asset IDs one origin query names. */
const ORIGIN_CHUNK = 1000;

/** Comments and likes a peer reads and writes on albums whose home is this instance, as one of the peer's users. */
@Injectable()
export class PeerActivityService {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private peerActor: PeerActor,
    private shadowUserRepository: ShadowUserRepository,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    @Inject(ActivityService) private activityService: ActivityService,
  ) {}

  async search(peer: string, albumId: string, request: ActivitySearch): Promise<ActivitySearchAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const assetId = request.asset && (await this.localAssetId(request.asset));
    const author = request.author && (await this.shadowUserRepository.findUser(this.db, request.author));
    if ((request.asset && !assetId) || (request.author && !author)) {
      return { activities: [] };
    }

    const found = await this.activityService.getAll(auth, {
      albumId,
      assetId,
      userId: author?.userId,
      type: request.type,
      level: request.level,
    });
    return { activities: await this.toPeerActivities(found) };
  }

  async statistics(peer: string, albumId: string, request: ActivityStatistics): Promise<ActivityStatisticsAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const assetId = request.asset && (await this.localAssetId(request.asset));
    if (request.asset && !assetId) {
      return { comments: 0, likes: 0 };
    }
    return this.activityService.getStatistics(auth, { albumId, assetId });
  }

  async create(peer: string, albumId: string, request: ActivityCreate): Promise<ActivityCreateAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const refuse = this.peerActor.refusal(peer, albumId);
    const assetId = request.asset && (await this.localAssetId(request.asset));
    if (request.asset && !assetId) {
      refuse(`no asset ${request.asset.assetId} of ${request.asset.assetInstance}`);
    }

    const { duplicate, value } = await this.activityService.create(auth, {
      albumId,
      assetId,
      type: request.type,
      comment: request.comment,
    });
    return {
      duplicate,
      activity: {
        id: value.id,
        createdAt: value.createdAt.toISOString(),
        type: value.type,
        comment: value.comment ?? null,
        user: { instance: peer, userId: request.userId },
        asset: request.asset ?? null,
      },
    };
  }

  async delete(peer: string, albumId: string, activityId: string, request: ActivityDelete): Promise<void> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const refuse = this.peerActor.refusal(peer, albumId);
    if (!z.uuid().safeParse(activityId).success) {
      refuse(`${activityId} is not an activity ID`);
    }
    if (!(await this.remoteAlbumRepository.hasActivity(this.db, albumId, activityId))) {
      refuse(`activity ${activityId} is not in the album`);
    }
    await this.activityService.delete(auth, activityId);
  }

  /** This instance's ID for an asset another instance names, or undefined when this instance does not hold it. */
  private async localAssetId(origin: AssetOrigin): Promise<string | undefined> {
    const localIds = await this.remoteAssetRepository.localIdsOf(this.db, [origin]);
    return localIds.get(origin);
  }

  /**
  The activities as the peer can read them: this instance's user and asset IDs are replaced with the instance
  and ID the peer knows them by. An activity on an asset that has no such name is left out.
  */
  private async toPeerActivities(activities: ActivityResponseDto[]): Promise<PeerActivity[]> {
    const assetOrigins = await this.assetOriginsOf(
      activities.map(({ assetId }) => assetId).filter((assetId) => assetId !== null),
    );
    const userOrigins = await this.shadowUserRepository.originsOf([...new Set(activities.map(({ user }) => user.id))]);

    const answer: PeerActivity[] = [];
    for (const activity of activities) {
      const userOrigin = userOrigins.get(activity.user.id);
      const assetOrigin = activity.assetId ? assetOrigins.get(activity.assetId) : undefined;
      if (!userOrigin || (activity.assetId && !assetOrigin)) {
        continue;
      }
      answer.push({
        id: activity.id,
        createdAt: activity.createdAt.toISOString(),
        type: activity.type,
        comment: activity.comment ?? null,
        user: userOrigin,
        asset: assetOrigin ?? null,
      });
    }
    return answer;
  }

  private async assetOriginsOf(assetIds: string[]): Promise<Map<string, AssetOrigin>> {
    const distinct = [...new Set(assetIds)];
    const origins = new Map<string, AssetOrigin>();
    for (let start = 0; start < distinct.length; start += ORIGIN_CHUNK) {
      const chunk = await this.remoteAssetRepository.originsOf(this.db, distinct.slice(start, start + ORIGIN_CHUNK));
      for (const [assetId, origin] of chunk) {
        origins.set(assetId, origin);
      }
    }
    return origins;
  }
}
