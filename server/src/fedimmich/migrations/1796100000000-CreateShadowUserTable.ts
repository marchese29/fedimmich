import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_shadow_user" (
  "userId" uuid NOT NULL,
  "instance" character varying NOT NULL,
  "handle" character varying NOT NULL,
  CONSTRAINT "fedimmich_shadow_user_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "fedimmich_shadow_user_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "fedimmich_shadow_user_instance_idx" ON "fedimmich_shadow_user" ("instance");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_shadow_user";`.execute(db);
}
