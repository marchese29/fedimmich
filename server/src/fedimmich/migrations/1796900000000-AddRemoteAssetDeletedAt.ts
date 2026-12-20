import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "fedimmich_remote_asset" ADD COLUMN "deletedAt" timestamptz;`.execute(db);
  await sql`ALTER TABLE "fedimmich_remote_asset" DROP CONSTRAINT "fedimmich_remote_asset_assetId_fkey";`.execute(db);
  await sql`DROP INDEX "fedimmich_remote_asset_instance_remoteId_idx";`.execute(db);
  await sql`CREATE UNIQUE INDEX "fedimmich_remote_asset_instance_remoteId_idx" ON "fedimmich_remote_asset" ("instance", "remoteId") WHERE "deletedAt" IS NULL;`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DELETE FROM "fedimmich_remote_asset" WHERE "deletedAt" IS NOT NULL;`.execute(db);
  await sql`DROP INDEX "fedimmich_remote_asset_instance_remoteId_idx";`.execute(db);
  await sql`CREATE UNIQUE INDEX "fedimmich_remote_asset_instance_remoteId_idx" ON "fedimmich_remote_asset" ("instance", "remoteId");`.execute(
    db,
  );
  await sql`ALTER TABLE "fedimmich_remote_asset" ADD CONSTRAINT "fedimmich_remote_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE;`.execute(
    db,
  );
  await sql`ALTER TABLE "fedimmich_remote_asset" DROP COLUMN "deletedAt";`.execute(db);
}
