import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_remote_content_cache" (
  "id" uuid NOT NULL,
  "uri" character varying NOT NULL,
  "state" character varying NOT NULL,
  "size" bigint,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "fedimmich_remote_content_cache_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fedimmich_remote_content_cache_uri_uq" UNIQUE ("uri"),
  CONSTRAINT "fedimmich_remote_content_cache_state_chk" CHECK ("state" IN ('downloading', 'ready'))
);`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_remote_content_cache";`.execute(db);
}
