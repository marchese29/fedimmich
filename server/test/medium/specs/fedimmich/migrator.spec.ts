import { Kysely, sql } from 'kysely';
import { runFedimmichMigrations } from 'src/fedimmich/migrator.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<any>;
let logger: LoggingRepository;

beforeAll(async () => {
  db = await getKyselyDB();
  logger = LoggingRepository.create();
});

describe('fedimmich migrator', () => {
  it('creates the fork tables', async () => {
    const { rows } = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_name IN (
        'fedimmich_migrations',
        'fedimmich_remote_content_cache',
        'fedimmich_shadow_user',
        'fedimmich_instance_key',
        'fedimmich_peer_key',
        'fedimmich_peer_cursor',
        'fedimmich_remote_album',
        'fedimmich_remote_asset'
      )`.execute(db);

    expect(rows.map((row) => row.table_name).toSorted()).toEqual([
      'fedimmich_instance_key',
      'fedimmich_migrations',
      'fedimmich_peer_cursor',
      'fedimmich_peer_key',
      'fedimmich_remote_album',
      'fedimmich_remote_asset',
      'fedimmich_remote_content_cache',
      'fedimmich_shadow_user',
    ]);
  });

  it('runs nothing the second time', async () => {
    await expect(runFedimmichMigrations(db, logger)).resolves.toBe(0);
  });

  it('is not reported by the schema drift check', async () => {
    // getSchemaDrift() reads its own connection from the environment, so point it at this test's database.
    const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
    const url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
    const config = { getEnv: () => ({ database: { config: { connectionType: 'url', url } } }) };
    const database = new DatabaseRepository(db, logger, config as unknown as ConfigRepository);

    const { items } = await database.getSchemaDrift();

    expect(items.filter((item) => JSON.stringify(item).includes('fedimmich'))).toEqual([]);
  });
});
