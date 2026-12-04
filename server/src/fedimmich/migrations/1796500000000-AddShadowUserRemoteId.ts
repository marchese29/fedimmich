import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "fedimmich_shadow_user" ADD "remoteId" uuid;`.execute(db);
  await sql`UPDATE "fedimmich_shadow_user" SET "remoteId" = "userId";`.execute(db);
  await sql`ALTER TABLE "fedimmich_shadow_user" ALTER COLUMN "remoteId" SET NOT NULL;`.execute(db);
  await sql`DROP INDEX "fedimmich_shadow_user_instance_idx";`.execute(db);
  await sql`CREATE UNIQUE INDEX "fedimmich_shadow_user_instance_remoteId_idx" ON "fedimmich_shadow_user" ("instance", "remoteId");`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX "fedimmich_shadow_user_instance_remoteId_idx";`.execute(db);
  await sql`CREATE INDEX "fedimmich_shadow_user_instance_idx" ON "fedimmich_shadow_user" ("instance");`.execute(db);
  await sql`ALTER TABLE "fedimmich_shadow_user" DROP COLUMN "remoteId";`.execute(db);
}
