import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { FedimmichDB, Tables } from 'src/fedimmich/peer-sync-base.js';
import { DB } from 'src/schema/index.js';

/** First key of a two-key advisory lock; the second is always 0. */
export const PEER_APPLY_LOCK = 73_431_003;

export type Trx = Kysely<FedimmichDB>;

/** A user row: `instance` is null for a local user. */
export type UserOrigin = { instance: string | null };

@Injectable()
export class PeerApplyRepository {
  private db: Kysely<FedimmichDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** Runs `fn` in one transaction, holding a lock that admits one batch at a time across the cluster. */
  batch<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${PEER_APPLY_LOCK}, 0)`.execute(trx);
      return fn(trx);
    });
  }

  async savepoint<T>(trx: Trx, fn: () => Promise<T>, recover: (error: unknown) => T | undefined): Promise<T> {
    await sql`SAVEPOINT peer_line`.execute(trx);
    try {
      const result = await fn();
      await sql`RELEASE SAVEPOINT peer_line`.execute(trx);
      return result;
    } catch (error) {
      const recovered = recover(error);
      if (recovered === undefined) {
        throw error;
      }
      await sql`ROLLBACK TO SAVEPOINT peer_line`.execute(trx);
      await sql`RELEASE SAVEPOINT peer_line`.execute(trx);
      return recovered;
    }
  }

  async getUser(userId: string, trx: Trx): Promise<UserOrigin | undefined> {
    return trx
      .selectFrom('user')
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'user.id')
      .select('fedimmich_shadow_user.instance')
      .where('user.id', '=', userId)
      .executeTakeFirst();
  }
}
