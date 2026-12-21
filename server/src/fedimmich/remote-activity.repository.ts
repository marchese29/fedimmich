import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_activity';

/** Rows per insert, so that a long list stays under the query's parameter limit. */
const INSERT_CHUNK = 1000;

type Tables = {
  [TABLE]: { albumId: string; activityId: string };
};

/** Which album of another instance each comment or like listed or made here belongs to. */
@Injectable()
export class RemoteActivityRepository {
  private db: Kysely<DB & Tables>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  async remember(albumId: string, activityIds: string[]): Promise<void> {
    for (const ids of chunk(activityIds, INSERT_CHUNK)) {
      await this.db
        .insertInto(TABLE)
        .values(ids.map((activityId) => ({ albumId, activityId })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  }

  /** The albums an activity ID was listed or made in. */
  async albumsOf(activityId: string): Promise<string[]> {
    const rows = await this.db.selectFrom(TABLE).select('albumId').where('activityId', '=', activityId).execute();
    return rows.map(({ albumId }) => albumId);
  }

  async forget(albumId: string, activityId: string): Promise<void> {
    await this.db.deleteFrom(TABLE).where('albumId', '=', albumId).where('activityId', '=', activityId).execute();
  }
}
