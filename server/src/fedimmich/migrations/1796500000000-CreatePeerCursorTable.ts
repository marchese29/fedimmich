import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_peer_cursor" (
  "instance" character varying NOT NULL,
  "type" character varying NOT NULL,
  "ack" text NOT NULL,
  CONSTRAINT "fedimmich_peer_cursor_pkey" PRIMARY KEY ("instance", "type")
);`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_peer_cursor";`.execute(db);
}
