import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** Removes what instances that are no longer trusted left behind. Every step does nothing when there is nothing to do. */
@Injectable()
export class DepartedInstanceSweep {
  /** The most rows one asset or user statement handles. */
  chunkSize = 1000;

  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private resolver: Resolver,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private remoteAssetRepository: RemoteAssetRepository,
    private shadowUserRepository: ShadowUserRepository,
    private peerCursorRepository: PeerCursorRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(DepartedInstanceSweep.name);
  }

  async run(trusted: string[]): Promise<void> {
    this.report('albums', await this.deleteAlbums(trusted));
    this.report('assets', await this.deleteAssets(trusted));
    this.report('users', await this.deleteUsers(trusted));
    this.report('avatars', await this.clearAvatars(trusted));
    this.report('cursor rows', await this.peerCursorRepository.clearExcept(trusted));
  }

  private report(what: string, count: number) {
    if (count > 0) {
      this.logger.log(`Removed ${count} ${what} of instances that are no longer trusted`);
    }
  }

  private async deleteAlbums(trusted: string[]): Promise<number> {
    const albumIds = await this.remoteAlbumRepository.getUnlisted(this.db, trusted);
    for (const albumId of albumIds) {
      await this.db.transaction().execute((trx) => this.remoteAlbumRepository.delete(trx, albumId));
    }
    return albumIds.length;
  }

  private async deleteAssets(trusted: string[]): Promise<number> {
    let total = 0;
    for (;;) {
      const ids = await this.remoteAssetRepository.getUnlinkedOfUnlisted(this.db, trusted, this.chunkSize);
      if (ids.length === 0) {
        return total;
      }
      await this.evictAll(await this.remoteAssetRepository.deleteAll(this.db, ids));
      total += ids.length;
    }
  }

  private async deleteUsers(trusted: string[]): Promise<number> {
    let total = 0;
    for (;;) {
      const paths = await this.shadowUserRepository.deleteUnusedOfUnlisted(trusted, this.chunkSize);
      if (paths.length === 0) {
        return total;
      }
      await this.evictAll(paths);
      total += paths.length;
    }
  }

  private async clearAvatars(trusted: string[]): Promise<number> {
    const paths = await this.shadowUserRepository.clearAvatarsOfUnlisted(trusted);
    await this.evictAll(paths);
    return paths.length;
  }

  private async evictAll(paths: string[]): Promise<void> {
    for (const path of paths) {
      if (path) {
        await this.resolver.evict(path);
      }
    }
  }
}
