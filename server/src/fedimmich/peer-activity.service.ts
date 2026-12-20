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
    const asset = await this.filterAsset(request.asset);
    const author = request.author ? await this.shadowUserRepository.findUser(this.db, request.author) : undefined;
    if (asset === null || (request.author && !author)) {
      return { activities: [] };
    }

    const found = await this.activityService.getAll(auth, {
      albumId,
      assetId: asset,
      userId: author?.userId,
      type: request.type,
      level: request.level,
    });
    return { activities: await this.named(found) };
  }

  async statistics(peer: string, albumId: string, request: ActivityStatistics): Promise<ActivityStatisticsAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const asset = await this.filterAsset(request.asset);
    if (asset === null) {
      return { comments: 0, likes: 0 };
    }
    return this.activityService.getStatistics(auth, { albumId, assetId: asset });
  }

  async create(peer: string, albumId: string, request: ActivityCreate): Promise<ActivityCreateAnswer> {
    const auth = await this.peerActor.authorize(peer, albumId, request.userId);
    const refuse = this.peerActor.refusal(peer, albumId);
    const assetId = await this.filterAsset(request.asset);
    if (request.asset && assetId === null) {
      refuse(`no asset ${request.asset.assetId} of ${request.asset.assetInstance}`);
    }

    const { duplicate, value } = await this.activityService.create(auth, {
      albumId,
      assetId: assetId ?? undefined,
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

  /** The local ID of a filter's asset; undefined for no filter, null for one this instance does not know. */
  private async filterAsset(origin?: AssetOrigin): Promise<string | undefined | null> {
    if (!origin) {
      return;
    }
    const localIds = await this.remoteAssetRepository.localIdsOf(this.db, [origin]);
    return localIds.get(origin) ?? null;
  }

  /** Names each activity's author and asset as other instances do. One whose asset has no origin is left out. */
  private async named(activities: ActivityResponseDto[]): Promise<PeerActivity[]> {
    const assetIds = [...new Set(activities.map(({ assetId }) => assetId).filter((id) => id !== null))];
    const assetOrigins = new Map<string, AssetOrigin>();
    for (let start = 0; start < assetIds.length; start += ORIGIN_CHUNK) {
      const chunk = await this.remoteAssetRepository.originsOf(this.db, assetIds.slice(start, start + ORIGIN_CHUNK));
      for (const [id, origin] of chunk) {
        assetOrigins.set(id, origin);
      }
    }
    const userOrigins = await this.shadowUserRepository.originsOf([...new Set(activities.map(({ user }) => user.id))]);

    const named: PeerActivity[] = [];
    for (const activity of activities) {
      const asset = activity.assetId ? assetOrigins.get(activity.assetId) : null;
      const user = userOrigins.get(activity.user.id);
      if (asset !== undefined && user !== undefined) {
        named.push({
          id: activity.id,
          createdAt: activity.createdAt.toISOString(),
          type: activity.type,
          comment: activity.comment ?? null,
          user: { instance: user.instance, userId: user.userId },
          asset,
        });
      }
    }
    return named;
  }
}
