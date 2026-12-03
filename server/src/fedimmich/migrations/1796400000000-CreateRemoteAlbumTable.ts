import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_remote_album" (
  "albumId" uuid NOT NULL,
  "instance" character varying NOT NULL,
  CONSTRAINT "fedimmich_remote_album_pkey" PRIMARY KEY ("albumId"),
  CONSTRAINT "fedimmich_remote_album_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "fedimmich_remote_album_instance_idx" ON "fedimmich_remote_album" ("instance");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_remote_album";`.execute(db);
}
