import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { KeyObject, createPublicKey } from 'node:crypto';
import z from 'zod';
import { instanceOrigin, parseFedimmichSettings } from 'src/fedimmich/config.js';
import { PEER_TIMEOUT_MS } from 'src/fedimmich/federation-api.js';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_peer_key';

type Tables = {
  [TABLE]: { instance: string; publicKey: string | null; attemptedAt: Date };
};

const KeyDocumentSchema = z.object({
  name: z.string(),
  publicKey: z.object({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: z.string() }),
  apiVersion: z.number(),
});

export class PeerKeyError extends Error {}

/** Other instances' public keys, fetched from their key documents. At most one fetch per instance per minute. */
@Injectable()
export class PeerKeyRepository {
  private db: Kysely<DB & Tables>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** The stored key, fetched from the instance when there is none. */
  async get(instance: string): Promise<KeyObject> {
    const stored = await this.read(instance);
    if (stored) {
      return stored;
    }
    if (!(await this.claim(instance))) {
      throw new PeerKeyError(`No key for ${instance}, and a fetch was tried within the last minute`);
    }
    return this.fetchAndStore(instance);
  }

  /** Fetches again if the limit allows; otherwise returns the stored key. */
  async refresh(instance: string): Promise<KeyObject> {
    if (await this.claim(instance)) {
      return this.fetchAndStore(instance);
    }
    const stored = await this.read(instance);
    if (!stored) {
      throw new PeerKeyError(`No key for ${instance}, and a fetch was tried within the last minute`);
    }
    return stored;
  }

  private async read(instance: string): Promise<KeyObject | undefined> {
    const row = await this.db.selectFrom(TABLE).select('publicKey').where('instance', '=', instance).executeTakeFirst();
    return row?.publicKey ? createPublicKey(row.publicKey) : undefined;
  }

  /** True when this caller may fetch: no attempt for the instance in the last minute, by any process. */
  private async claim(instance: string): Promise<boolean> {
    const { rows } = await sql`
      INSERT INTO ${sql.table(TABLE)} (instance, "attemptedAt") VALUES (${instance}, now())
      ON CONFLICT (instance) DO UPDATE SET "attemptedAt" = now()
        WHERE ${sql.table(TABLE)}."attemptedAt" < now() - interval '60 seconds'
      RETURNING instance`.execute(this.db);
    return rows.length > 0;
  }

  private async fetchAndStore(instance: string): Promise<KeyObject> {
    const key = await this.fetchKey(instance);
    await this.db
      .updateTable(TABLE)
      .set({ publicKey: key.export({ type: 'spki', format: 'pem' }).toString() })
      .where('instance', '=', instance)
      .execute();
    return key;
  }

  private async fetchKey(instance: string): Promise<KeyObject> {
    const url = `${instanceOrigin(parseFedimmichSettings(), instance)}/.well-known/fedimmich`;
    let body: unknown;
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
      if (response.status !== 200) {
        throw new PeerKeyError(`Key document for ${instance} answered ${response.status}`);
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof PeerKeyError) {
        throw error;
      }
      throw new PeerKeyError(`Key document for ${instance} could not be read`, { cause: error });
    }

    const document = KeyDocumentSchema.safeParse(body);
    if (!document.success) {
      throw new PeerKeyError(`Key document for ${instance} is malformed`);
    }
    if (document.data.name !== instance) {
      throw new PeerKeyError(`Key document for ${instance} names ${document.data.name}`);
    }
    try {
      return createPublicKey({ key: document.data.publicKey, format: 'jwk' });
    } catch (error) {
      throw new PeerKeyError(`Key document for ${instance} holds an unusable key`, { cause: error });
    }
  }
}
