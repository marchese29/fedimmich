import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_peer_key" (
  "instance" text NOT NULL,
  "publicKey" text,
  "attemptedAt" timestamp with time zone NOT NULL,
  CONSTRAINT "fedimmich_peer_key_pkey" PRIMARY KEY ("instance")
);`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_peer_key";`.execute(db);
}
