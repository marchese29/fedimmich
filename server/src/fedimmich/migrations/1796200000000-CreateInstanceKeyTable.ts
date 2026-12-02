import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_instance_key" (
  "id" boolean NOT NULL DEFAULT true,
  "publicKey" text NOT NULL,
  "privateKey" text NOT NULL,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "fedimmich_instance_key_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fedimmich_instance_key_single_row_chk" CHECK ("id")
);`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_instance_key";`.execute(db);
}
