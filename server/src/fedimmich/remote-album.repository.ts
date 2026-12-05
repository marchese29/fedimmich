import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_remote_album';

type Tables = {
  [TABLE]: { albumId: string; home: string; remoteId: string };
};

/** An album as its home sends it; `remoteId` is the album's ID there. */
export type RemoteAlbumInput = {
  remoteId: string;
  albumName: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  albumThumbnailAssetId: string | null;
  isActivityEnabled: boolean;
  order: AssetOrder;
};

const inTransaction = (trx: Kysely<DB>) => {
  if (!trx.isTransaction) {
    throw new Error('A remote album is written inside a transaction');
  }
  return trx.withTables<Tables>();
};

/** Albums whose home is another instance, keyed by home and the album's ID there. */
@Injectable()
export class RemoteAlbumRepository {
  async find(trx: Kysely<DB>, home: string, remoteId: string): Promise<string | undefined> {
    const row = await trx
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select('albumId')
      .where('home', '=', home)
      .where('remoteId', '=', remoteId)
      .executeTakeFirst();
    return row?.albumId;
  }

  /** Creates or updates the album, and returns its local ID. A change to `updatedAt` alone is not written. */
  async upsert(trx: Kysely<DB>, home: string, input: RemoteAlbumInput): Promise<string> {
    const db = inTransaction(trx);
    const { remoteId, updatedAt, ...fields } = input;

    const albumId = await this.find(trx, home, remoteId);
    if (albumId) {
      const { albumName, description, createdAt, albumThumbnailAssetId, isActivityEnabled, order } = fields;
      await db
        .updateTable('album')
        .set(fields)
        .where('id', '=', albumId)
        .where(
          sql<boolean>`("albumName", "description", "createdAt", "albumThumbnailAssetId", "isActivityEnabled", "order")
            IS DISTINCT FROM
            (${albumName}, ${description}, ${createdAt}::timestamptz, ${albumThumbnailAssetId}::uuid, ${isActivityEnabled}, ${order})`,
        )
        .execute();
      return albumId;
    }

    const { id } = await db
      .insertInto('album')
      .values({ ...fields, updatedAt })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto(TABLE).values({ albumId: id, home, remoteId }).execute();
    return id;
  }

  /** Adds the member, or changes its role. An unchanged member is not written. */
  async upsertMember(trx: Kysely<DB>, albumId: string, userId: string, role: AlbumUserRole): Promise<void> {
    await inTransaction(trx)
      .insertInto('album_user')
      .values({ albumId, userId, role })
      .onConflict((oc) =>
        oc
          .columns(['albumId', 'userId'])
          .doUpdateSet({ role })
          .where('album_user.role', 'is distinct from', (eb) => eb.ref('excluded.role')),
      )
      .execute();
  }

  async getOwner(trx: Kysely<DB>, albumId: string): Promise<string | undefined> {
    const row = await trx
      .selectFrom('album_user')
      .select('userId')
      .where('albumId', '=', albumId)
      .where('role', '=', AlbumUserRole.Owner)
      .executeTakeFirst();
    return row?.userId;
  }
}
