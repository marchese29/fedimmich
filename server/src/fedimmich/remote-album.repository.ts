import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { DB } from 'src/schema/index.js';

/** Albums held here whose home is another instance. */
@Injectable()
export class RemoteAlbumRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** The album's home instance; undefined for a local album or none. */
  async getHome(albumId: string, trx: Kysely<FedimmichDB> = this.db): Promise<string | undefined> {
    const row = await trx
      .selectFrom('fedimmich_remote_album')
      .select('instance')
      .where('albumId', '=', albumId)
      .executeTakeFirst();
    return row?.instance;
  }

  async create(albumId: string, instance: string, trx: Kysely<FedimmichDB> = this.db): Promise<void> {
    await trx.insertInto('fedimmich_remote_album').values({ albumId, instance }).execute();
  }
}
