import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_album_inviter';

/** Who added each member of an album that is homed here. */
@Injectable()
export class AlbumInviterRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** Records `inviterId` for the existing users who are not members yet of an existing album, replacing a row left by an earlier add. */
  async record(albumId: string, inviterId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.db
      .insertInto(TABLE)
      .columns(['albumId', 'userId', 'inviterId'])
      .expression((eb) =>
        eb
          .selectFrom(['album', 'user'])
          .select(['album.id as albumId', 'user.id as userId', sql<string>`${inviterId}::uuid`.as('inviterId')])
          .where('album.id', '=', albumId)
          .where('user.id', 'in', userIds)
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom('album_user')
                  .select(sql`1`.as('one'))
                  .where('album_user.albumId', '=', albumId)
                  .whereRef('album_user.userId', '=', 'user.id'),
              ),
            ),
          ),
      )
      .onConflict((oc) =>
        oc.columns(['albumId', 'userId']).doUpdateSet((eb) => ({ inviterId: eb.ref('excluded.inviterId') })),
      )
      .execute();
  }
}
