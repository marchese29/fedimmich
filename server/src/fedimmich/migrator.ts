import { Kysely } from 'kysely';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export const runFedimmichMigrations = async (db: Kysely<any>, logger: LoggingRepository): Promise<number> => {
  const migrator = new Migrator({
    db,
    migrationTableName: 'fedimmich_migrations',
    migrationLockTableName: 'fedimmich_migrations_lock',
    allowUnorderedMigrations: false,
    provider: new FileMigrationProvider({
      fs: { readdir },
      path: { join },
      import: (filePath) => import(filePath),
      migrationFolder: join(import.meta.dirname, 'migrations'),
    }),
  });

  const { error, results = [] } = await migrator.migrateToLatest();

  for (const result of results) {
    if (result.status === 'Success') {
      logger.log(`Fedimmich migration "${result.migrationName}" succeeded`);
    } else if (result.status === 'Error') {
      logger.warn(`Fedimmich migration "${result.migrationName}" failed`);
    }
  }

  if (error) {
    logger.error(`Fedimmich migrations failed: ${error}`);
    throw error;
  }

  return results.length;
};
