import { Kysely, sql } from 'kysely';
import { sign, verify } from 'node:crypto';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { getKyselyDB } from 'test/utils.js';

const opened: Kysely<any>[] = [];

const newDatabase = async () => {
  const db = await getKyselyDB();
  opened.push(db);
  return db;
};

// A second Kysely instance, so a race runs on separate connections, against the same test database.
const connectTo = async (db: Kysely<any>) => {
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
  const url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
  const other = new Kysely<any>(getKyselyConfig({ connectionType: 'url', url }));
  opened.push(other);
  return other;
};

afterAll(async () => {
  await Promise.all(opened.map((db) => db.destroy()));
});

describe(InstanceKeyRepository.name, () => {
  let db: Kysely<any>;

  beforeEach(async () => {
    db = await newDatabase();
  });

  it('creates an Ed25519 key whose halves match', async () => {
    const { publicKey, privateKey } = await new InstanceKeyRepository(db).getOrCreate();

    expect(publicKey.asymmetricKeyType).toBe('ed25519');
    const data = Buffer.from('hello');
    expect(verify(null, data, publicKey, sign(null, data, privateKey))).toBe(true);
  });

  it('returns the stored key to another instance of the repository', async () => {
    const first = await new InstanceKeyRepository(db).getOrCreate();
    const second = await new InstanceKeyRepository(db).getOrCreate();

    expect(second.publicKey.equals(first.publicKey)).toBe(true);
    expect(second.privateKey.equals(first.privateKey)).toBe(true);
  });

  it('gives racing callers the same key and stores one row', async () => {
    const other = await connectTo(db);

    const [a, b] = await Promise.all([
      new InstanceKeyRepository(db).getOrCreate(),
      new InstanceKeyRepository(other).getOrCreate(),
    ]);

    expect(b.publicKey.equals(a.publicKey)).toBe(true);
    const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM "fedimmich_instance_key"`.execute(db);
    expect(Number(rows[0].n)).toBe(1);
  });

  it('refuses a second row', async () => {
    await expect(
      sql`INSERT INTO "fedimmich_instance_key" ("id", "publicKey", "privateKey") VALUES (false, 'x', 'y')`.execute(db),
    ).rejects.toThrow('fedimmich_instance_key_single_row_chk');
  });
});
