import { Kysely, sql } from 'kysely';

// The tables the sync stream reads. A restore drops them, and their triggers, but not the schema.
const TABLES = ['user', 'asset', 'asset_exif', 'asset_file', 'asset_edit', 'album', 'album_user', 'album_asset'];

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE SCHEMA IF NOT EXISTS fedimmich;`.execute(db);
  await sql`CREATE OR REPLACE FUNCTION fedimmich.notify_peer_sync()
  RETURNS TRIGGER
  LANGUAGE PLPGSQL
  AS $$
  BEGIN
    PERFORM pg_notify('fedimmich_peer_sync', '');
    RETURN NULL;
  END
  $$;`.execute(db);
  for (const table of TABLES) {
    await sql`CREATE OR REPLACE TRIGGER "fedimmich_peer_sync_notify"
  AFTER INSERT OR UPDATE OR DELETE ON ${sql.table(table)}
  FOR EACH STATEMENT
  EXECUTE FUNCTION fedimmich.notify_peer_sync();`.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const table of TABLES) {
    await sql`DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON ${sql.table(table)};`.execute(db);
  }
  await sql`DROP FUNCTION IF EXISTS fedimmich.notify_peer_sync();`.execute(db);
  await sql`DROP SCHEMA IF EXISTS fedimmich;`.execute(db);
}
