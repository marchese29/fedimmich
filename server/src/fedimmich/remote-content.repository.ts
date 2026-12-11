import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_remote_album: { albumId: string };
  fedimmich_remote_asset: { assetId: string };
};

/** Looks up whether albums and assets are remote content, which cannot be shared by public link. */
@Injectable()
export class RemoteContentRepository {
  private db: Kysely<DB & Tables>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  async isShadowAlbum(albumId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('fedimmich_remote_album')
      .select('albumId')
      .where('albumId', '=', albumId)
      .executeTakeFirst();
    return row !== undefined;
  }

  async remoteAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('fedimmich_remote_asset')
      .select('assetId')
      .where('assetId', 'in', ids)
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }
}
