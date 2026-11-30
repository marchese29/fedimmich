import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX "fedimmich_remote_content_cache_ready_idx"
  ON "fedimmich_remote_content_cache" ("createdAt", "id") INCLUDE ("size")
  WHERE "state" = 'ready';`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX "fedimmich_remote_content_cache_ready_idx";`.execute(db);
}
