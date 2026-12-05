import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_remote_asset" (
  "assetId" uuid NOT NULL,
  "instance" text NOT NULL,
  "remoteId" uuid NOT NULL,
  "lineHash" text NOT NULL,
  CONSTRAINT "fedimmich_remote_asset_pkey" PRIMARY KEY ("assetId"),
  CONSTRAINT "fedimmich_remote_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE UNIQUE INDEX "fedimmich_remote_asset_instance_remoteId_idx" ON "fedimmich_remote_asset" ("instance", "remoteId");`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_remote_asset";`.execute(db);
}
