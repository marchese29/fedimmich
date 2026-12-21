import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_remote_activity" (
  "albumId" uuid NOT NULL,
  "activityId" uuid NOT NULL,
  CONSTRAINT "fedimmich_remote_activity_pkey" PRIMARY KEY ("albumId", "activityId"),
  CONSTRAINT "fedimmich_remote_activity_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "fedimmich_remote_activity_activityId_idx" ON "fedimmich_remote_activity" ("activityId");`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_remote_activity";`.execute(db);
}
