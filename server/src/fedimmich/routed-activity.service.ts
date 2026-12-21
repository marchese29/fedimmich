import { BadGatewayException, BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import {
  ActivityCreateDto,
  ActivityDto,
  ActivityResponseDto,
  ActivitySearchDto,
  ActivityStatisticsResponseDto,
  MaybeDuplicate,
} from 'src/dtos/activity.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { mapUser } from 'src/dtos/user.dto.js';
import { Permission } from 'src/enum.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { PeerActivity } from 'src/fedimmich/peer-activity.js';
import { RemoteActivityRepository } from 'src/fedimmich/remote-activity.repository.js';
import { AssetOrigin, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { DB } from 'src/schema/index.js';
import { ActivityService } from 'src/services/activity.service.js';

/** How many asset origins one lookup names. */
const ORIGIN_CHUNK = 1000;

const assetKey = ({ assetInstance, assetId }: AssetOrigin) => JSON.stringify([assetInstance, assetId]);

/**
Immich's `ActivityService`, used in its place. Comments and likes on an album of another instance
are read and written at that instance, and are not stored here.
*/
@Injectable()
export class RoutedActivityService extends ActivityService {
  // Properties, so that the constructor stays Immich's.
  @Inject(AlbumWriteRouter) private albumWriteRouter!: AlbumWriteRouter;
  @InjectKysely() private db!: Kysely<DB>;
  @Inject(RemoteActivityRepository) private remoteActivityRepository!: RemoteActivityRepository;
  @Inject(RemoteAssetRepository) private remoteAssetRepository!: RemoteAssetRepository;

  /** Answers nothing when the home cannot be reached. */
  override async getAll(auth: AuthDto, dto: ActivitySearchDto): Promise<ActivityResponseDto[]> {
    const home = await this.albumWriteRouter.homeOf(dto.albumId);
    if (!home) {
      return super.getAll(auth, dto);
    }
    const asset = dto.assetId ? await this.assetOriginOf(dto.assetId) : undefined;
    if (dto.assetId && !asset) {
      return [];
    }
    const author = dto.userId ? await this.shadowUserRepository.originOf(dto.userId) : undefined;

    const { activities } = await this.albumWriteRouter.read(
      home,
      (peer) =>
        peer.searchActivities(home.remoteId, {
          userId: auth.user.id,
          asset,
          author,
          type: dto.type,
          level: dto.level,
        }),
      { activities: [] },
    );
    const shown = await this.toLocalActivities(activities);
    await this.remoteActivityRepository.remember(
      dto.albumId,
      shown.map(({ id }) => id),
    );
    return shown;
  }

  /** Answers zeros when the home cannot be reached. */
  override async getStatistics(auth: AuthDto, dto: ActivityDto): Promise<ActivityStatisticsResponseDto> {
    const home = await this.albumWriteRouter.homeOf(dto.albumId);
    if (!home) {
      return super.getStatistics(auth, dto);
    }
    const asset = dto.assetId ? await this.assetOriginOf(dto.assetId) : undefined;
    if (dto.assetId && !asset) {
      return { comments: 0, likes: 0 };
    }
    return this.albumWriteRouter.read(
      home,
      (peer) => peer.activityStatistics(home.remoteId, { userId: auth.user.id, asset }),
      { comments: 0, likes: 0 },
    );
  }

  override async create(auth: AuthDto, dto: ActivityCreateDto): Promise<MaybeDuplicate<ActivityResponseDto>> {
    const home = await this.albumWriteRouter.homeOf(dto.albumId);
    if (!home) {
      return super.create(auth, dto);
    }
    const asset = dto.assetId ? await this.assetOriginOf(dto.assetId) : undefined;
    if (dto.assetId && !asset) {
      throw new BadRequestException('Asset not found');
    }

    const { duplicate, activity } = await this.albumWriteRouter.send(home, (peer) =>
      peer.createActivity(home.remoteId, { userId: auth.user.id, type: dto.type, comment: dto.comment, asset }),
    );
    const [value] = await this.toLocalActivities([activity]);
    if (!value) {
      throw new BadGatewayException("The album's instance answered with an activity that cannot be shown");
    }
    await this.remoteActivityRepository.remember(dto.albumId, [value.id]);
    return { duplicate, value };
  }

  /** A comment this instance holds is Immich's to delete; any other is deleted at the home of its album. */
  override async delete(auth: AuthDto, id: string): Promise<void> {
    const allowed = await this.checkAccess({ auth, permission: Permission.ActivityDelete, ids: [id] });
    if (allowed.has(id)) {
      return this.activityRepository.delete(id);
    }
    const albumIds = await this.remoteActivityRepository.albumsOf(id);
    if (albumIds.length === 0) {
      return super.delete(auth, id);
    }
    for (const albumId of albumIds) {
      const home = await this.albumWriteRouter.homeOf(albumId);
      if (!home) {
        continue;
      }
      await this.albumWriteRouter.send(home, (peer) =>
        peer.deleteActivity(home.remoteId, id, { userId: auth.user.id }),
      );
      await this.remoteActivityRepository.forget(albumId, id);
    }
  }

  /** The origin of a local asset; nothing when the ID names no asset. */
  private async assetOriginOf(assetId: string): Promise<AssetOrigin | undefined> {
    const origins = await this.remoteAssetRepository.originsOf(this.db, [assetId]);
    return origins.get(assetId);
  }

  /**
  The home's activities as Immich answers them: the instance and ID of each user and asset are replaced with
  this instance's IDs. One with an author this instance lacks or has deleted, or an asset it lacks or has
  trashed, is left out.
  */
  private async toLocalActivities(activities: PeerActivity[]): Promise<ActivityResponseDto[]> {
    const origins = new Map(activities.flatMap(({ asset }) => (asset ? [[assetKey(asset), asset] as const] : [])));
    const assetIds = new Map<string, string>();
    for (const batch of chunk(origins.values().toArray(), ORIGIN_CHUNK)) {
      const found = await this.remoteAssetRepository.localIdsOf(this.db, batch);
      for (const origin of batch) {
        const localId = found.get(origin);
        if (localId) {
          assetIds.set(assetKey(origin), localId);
        }
      }
    }
    const untrashed = new Set<string>();
    for (const batch of chunk(assetIds.values().toArray(), ORIGIN_CHUNK)) {
      for (const id of await this.remoteAssetRepository.untrashedAmong(this.db, batch)) {
        untrashed.add(id);
      }
    }
    const users = await this.shadowUserRepository.findUsers(activities.map(({ user }) => user));

    return activities.flatMap(({ id, createdAt, type, comment, user, asset }) => {
      const author = users.get(user);
      const assetId = asset && assetIds.get(assetKey(asset));
      if (!author || (asset && (!assetId || !untrashed.has(assetId)))) {
        return [];
      }
      return { id, createdAt: new Date(createdAt), type, comment, assetId: assetId ?? null, user: mapUser(author) };
    });
  }
}
