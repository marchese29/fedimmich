import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { KeyObject, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { DB } from 'src/schema/index.js';

const TABLE = 'fedimmich_instance_key';

type Tables = {
  [TABLE]: { id: boolean; publicKey: string; privateKey: string };
};

export type InstanceKey = { publicKey: KeyObject; privateKey: KeyObject };

@Injectable()
export class InstanceKeyRepository {
  private db: Kysely<DB & Tables>;
  private key?: InstanceKey;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  /** The instance's Ed25519 key, created on first use. */
  async getOrCreate(): Promise<InstanceKey> {
    if (!this.key) {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      await this.db
        .insertInto(TABLE)
        .values({
          id: true,
          publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      // A concurrent caller may have won the insert, so read back whichever row exists.
      const row = await this.db.selectFrom(TABLE).select(['publicKey', 'privateKey']).executeTakeFirstOrThrow();
      this.key = { publicKey: createPublicKey(row.publicKey), privateKey: createPrivateKey(row.privateKey) };
    }
    return this.key;
  }
}
