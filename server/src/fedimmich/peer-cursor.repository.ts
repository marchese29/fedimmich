import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { parseAck } from 'src/fedimmich/peer-sync-payload.js';
import { DB } from 'src/schema/index.js';

/** The latest ack of each line type pulled from each instance. */
@Injectable()
export class PeerCursorRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** The acks, ready for a sync request body. */
  async getAll(instance: string, trx: Kysely<FedimmichDB> = this.db): Promise<string[]> {
    const rows = await trx
      .selectFrom('fedimmich_peer_cursor')
      .select('ack')
      .where('instance', '=', instance)
      .orderBy('type')
      .execute();
    return rows.map(({ ack }) => ack);
  }

  /** Replaces the cursor of each ack's type. */
  async save(instance: string, acks: string[], trx: Kysely<FedimmichDB> = this.db): Promise<void> {
    const byType = new Map(acks.map((ack) => [parseAck(ack).type, ack]));
    if (byType.size === 0) {
      return;
    }
    await trx
      .insertInto('fedimmich_peer_cursor')
      .values([...byType].map(([type, ack]) => ({ instance, type, ack })))
      .onConflict((oc) => oc.columns(['instance', 'type']).doUpdateSet((eb) => ({ ack: eb.ref('excluded.ack') })))
      .execute();
  }

  async deleteAll(instance: string, trx: Kysely<FedimmichDB> = this.db): Promise<void> {
    await trx.deleteFrom('fedimmich_peer_cursor').where('instance', '=', instance).execute();
  }
}
