import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_remote_album: { albumId: string; home: string; remoteId: string };
  fedimmich_remote_asset: { assetId: string; instance: string; remoteId: string; lineHash: string };
  fedimmich_shadow_user: { userId: string; instance: string; remoteId: string; handle: string };
};

/** Removes what instances that are no longer trusted left behind. Every step does nothing when there is nothing to do. */
@Injectable()
export class DepartedInstanceSweep {
  /** The most rows one asset or user statement handles. */
  chunkSize = 1000;

  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private resolver: Resolver,
    private albums: RemoteAlbumRepository,
    private cursors: PeerCursorRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(DepartedInstanceSweep.name);
  }

  async run(trusted: string[]): Promise<void> {
    this.report('albums', await this.deleteAlbums(trusted));
    this.report('assets', await this.deleteAssets(trusted));
    this.report('users', await this.deleteUsers(trusted));
    this.report('avatars', await this.clearAvatars(trusted));
    this.report('cursor rows', await this.cursors.clearExcept(trusted));
  }

  private report(what: string, count: number) {
    if (count > 0) {
      this.logger.log(`Removed ${count} ${what} of instances that are no longer trusted`);
    }
  }

  private async deleteAlbums(trusted: string[]): Promise<number> {
    const rows = await this.db
      .withTables<Tables>()
      .selectFrom('fedimmich_remote_album')
      .select('albumId')
      .where('home', '<>', sql<string>`all(${trusted})`)
      .execute();
    for (const { albumId } of rows) {
      await this.db.transaction().execute((trx) => this.albums.delete(trx, albumId));
    }
    return rows.length;
  }

  private async deleteAssets(trusted: string[]): Promise<number> {
    const db = this.db.withTables<Tables>();
    let total = 0;
    for (;;) {
      const rows = await db
        .selectFrom('fedimmich_remote_asset')
        .select('fedimmich_remote_asset.assetId')
        .where('fedimmich_remote_asset.instance', '<>', sql<string>`all(${trusted})`)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('album_asset')
                .select('album_asset.assetId')
                .whereRef('album_asset.assetId', '=', 'fedimmich_remote_asset.assetId'),
            ),
          ),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset as still')
                .innerJoin('album_asset as held', 'held.assetId', 'still.id')
                .select('still.id')
                .whereRef('still.livePhotoVideoId', '=', 'fedimmich_remote_asset.assetId'),
            ),
          ),
        )
        .limit(this.chunkSize)
        .execute();
      if (rows.length === 0) {
        return total;
      }
      total += await this.deleteAssetChunk(rows.map(({ assetId }) => assetId));
    }
  }

  private async deleteAssetChunk(ids: string[]): Promise<number> {
    const paths = await this.pathsOf(ids);
    await this.db.deleteFrom('asset').where('id', 'in', ids).execute();
    await this.evictAll(paths);
    return ids.length;
  }

  private async pathsOf(ids: string[]): Promise<string[]> {
    const originals = await this.db.selectFrom('asset').select('originalPath').where('id', 'in', ids).execute();
    const files = await this.db.selectFrom('asset_file').select('path').where('assetId', 'in', ids).execute();
    return [...originals.map(({ originalPath }) => originalPath), ...files.map(({ path }) => path)];
  }

  private async deleteUsers(trusted: string[]): Promise<number> {
    const db = this.db.withTables<Tables>();
    let total = 0;
    for (;;) {
      const rows = await db
        .deleteFrom('user')
        .where('user.id', 'in', (eb) =>
          eb
            .selectFrom('fedimmich_shadow_user')
            .select('fedimmich_shadow_user.userId')
            .where('fedimmich_shadow_user.instance', '<>', sql<string>`all(${trusted})`)
            .where((eb2) =>
              eb2.not(
                eb2.exists(
                  eb2
                    .selectFrom('album_user')
                    .select('album_user.userId')
                    .whereRef('album_user.userId', '=', 'fedimmich_shadow_user.userId'),
                ),
              ),
            )
            .where((eb2) =>
              eb2.not(
                eb2.exists(
                  eb2
                    .selectFrom('asset')
                    .select('asset.id')
                    .whereRef('asset.ownerId', '=', 'fedimmich_shadow_user.userId'),
                ),
              ),
            )
            .limit(this.chunkSize),
        )
        .returning('profileImagePath')
        .execute();
      if (rows.length === 0) {
        return total;
      }
      total += rows.length;
      await this.evictAll(rows.map(({ profileImagePath }) => profileImagePath));
    }
  }

  private async clearAvatars(trusted: string[]): Promise<number> {
    const olds = await sql<{ profileImagePath: string }>`
      WITH old AS (
        SELECT "user"."id", "user"."profileImagePath" AS "path"
        FROM "user"
        INNER JOIN "fedimmich_shadow_user" ON "fedimmich_shadow_user"."userId" = "user"."id"
        WHERE "fedimmich_shadow_user"."instance" <> ALL(${trusted}) AND "user"."profileImagePath" <> ''
      )
      UPDATE "user" SET "profileImagePath" = '', "profileChangedAt" = now()
      FROM old WHERE "user"."id" = old."id"
      RETURNING old."path" AS "profileImagePath"`.execute(this.db);
    await this.evictAll(olds.rows.map(({ profileImagePath }) => profileImagePath));
    return olds.rows.length;
  }

  private async evictAll(paths: string[]): Promise<void> {
    for (const path of paths) {
      if (path) {
        await this.resolver.evict(path);
      }
    }
  }
}
