import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { PeerAck, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_peer_cursor';

type Tables = {
  [TABLE]: { instance: string; type: string; ack: string };
};

/** How far this instance has pulled from each peer: the last ack of each cursor type. */
@Injectable()
export class PeerCursorRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** The cursors to send on the next pull. */
  async get(instance: string): Promise<string[]> {
    const rows = await this.db
      .withTables<Tables>()
      .selectFrom(TABLE)
      .select('ack')
      .where('instance', '=', instance)
      .orderBy('type')
      .execute();
    return rows.map(({ ack }) => ack);
  }

  async save(trx: Kysely<DB>, instance: string, acks: PeerAck[]): Promise<void> {
    if (acks.length === 0) {
      return;
    }
    await trx
      .withTables<Tables>()
      .insertInto(TABLE)
      .values(acks.map((ack) => ({ instance, type: ack.type, ack: toAck(ack.type, ack.updateId, ack.extraId) })))
      .onConflict((oc) => oc.columns(['instance', 'type']).doUpdateSet((eb) => ({ ack: eb.ref('excluded.ack') })))
      .execute();
  }

  /** Deletes the cursors of every instance not in `trusted`, and returns how many rows went. */
  async clearExcept(trusted: string[]): Promise<number> {
    const result = await this.db
      .withTables<Tables>()
      .deleteFrom(TABLE)
      .where('instance', '<>', sql<string>`all(${trusted})`)
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  async clear(trx: Kysely<DB>, instance: string): Promise<void> {
    await trx.withTables<Tables>().deleteFrom(TABLE).where('instance', '=', instance).execute();
  }
}
