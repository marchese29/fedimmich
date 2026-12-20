import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { OnJob } from 'src/decorators.js';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { UpdateAssetDto } from 'src/dtos/asset.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetVisibility, JobName, JobStatus, Permission, QueueName } from 'src/enum.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import type { JobOf } from 'src/types.js';

/**
Immich's `AssetService`, used in its place. Locking one photo does not take it out of its albums, as
locking in bulk does, so a photo in an album of another instance is refused.
*/
@Injectable()
export class GuardedAssetService extends AssetService {
  // Properties, so that the constructor stays Immich's.
  @InjectKysely() private db!: Kysely<DB>;
  @Inject(RemoteAlbumRepository) private remoteAlbumRepository!: RemoteAlbumRepository;

  override async update(auth: AuthDto, id: string, dto: UpdateAssetDto): Promise<AssetResponseDto> {
    if (dto.visibility === AssetVisibility.Locked) {
      await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
      if (await this.remoteAlbumRepository.anyHoldsAsset(this.db, id)) {
        throw new BadRequestException('Remove this photo from albums on other servers before locking it');
      }
    }
    return super.update(auth, id, dto);
  }

  // Immich finds job handlers on the class's own prototype only.
  @OnJob({ name: JobName.AssetDeleteCheck, queue: QueueName.BackgroundTask })
  override handleAssetDeletionCheck(): Promise<JobStatus> {
    return super.handleAssetDeletionCheck();
  }

  @OnJob({ name: JobName.AssetDelete, queue: QueueName.BackgroundTask })
  override handleAssetDeletion(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    return super.handleAssetDeletion(job);
  }
}
