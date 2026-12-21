import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "fedimmich_album_inviter" (
  "albumId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  "inviterId" uuid NOT NULL,
  CONSTRAINT "fedimmich_album_inviter_pkey" PRIMARY KEY ("albumId", "userId"),
  CONSTRAINT "fedimmich_album_inviter_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "fedimmich_album_inviter_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "fedimmich_album_inviter_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "fedimmich_album_inviter_userId_idx" ON "fedimmich_album_inviter" ("userId");`.execute(db);
  await sql`CREATE INDEX "fedimmich_album_inviter_inviterId_idx" ON "fedimmich_album_inviter" ("inviterId");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "fedimmich_album_inviter";`.execute(db);
}
