import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumInviterRepository } from 'src/fedimmich/album-inviter.repository.js';
import { Tables } from 'src/fedimmich/peer-sync-base.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = async () => {
  const sut = new AlbumInviterRepository(db);
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user: owner } = await ctx.newUser();
  const { user: editor } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: owner.id });
  const inviterOf = async (userId: string) => {
    const row = await db
      .withTables<Pick<Tables, 'fedimmich_album_inviter'>>()
      .selectFrom('fedimmich_album_inviter')
      .select('inviterId')
      .where('albumId', '=', album.id)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row?.inviterId;
  };
  return { sut, ctx, owner, editor, album, inviterOf };
};

describe(AlbumInviterRepository.name, () => {
  describe('record', () => {
    it('records the inviter for each user who is not a member', async () => {
      const { sut, ctx, owner, album, inviterOf } = await setup();
      const { user: eve } = await ctx.newUser();
      const { user: finn } = await ctx.newUser();

      await sut.record(album.id, owner.id, [eve.id, finn.id]);

      expect(await inviterOf(eve.id)).toBe(owner.id);
      expect(await inviterOf(finn.id)).toBe(owner.id);
    });

    it('keeps the inviter of a member named again', async () => {
      const { sut, ctx, owner, editor, album, inviterOf } = await setup();
      const { user: eve } = await ctx.newUser();
      await sut.record(album.id, owner.id, [eve.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: eve.id });

      await sut.record(album.id, editor.id, [eve.id]);

      expect(await inviterOf(eve.id)).toBe(owner.id);
    });

    it('records nothing for the owner, who is a member', async () => {
      const { sut, owner, editor, album, inviterOf } = await setup();

      await sut.record(album.id, editor.id, [owner.id]);

      expect(await inviterOf(owner.id)).toBeUndefined();
    });

    it('replaces the row a failed add left for a user who is not a member', async () => {
      const { sut, ctx, owner, editor, album, inviterOf } = await setup();
      const { user: eve } = await ctx.newUser();
      await sut.record(album.id, owner.id, [eve.id]);

      await sut.record(album.id, editor.id, [eve.id]);

      expect(await inviterOf(eve.id)).toBe(editor.id);
    });

    it('records a user named twice once', async () => {
      const { sut, ctx, owner, album, inviterOf } = await setup();
      const { user: eve } = await ctx.newUser();

      await sut.record(album.id, owner.id, [eve.id, eve.id]);

      expect(await inviterOf(eve.id)).toBe(owner.id);
    });

    it('records nothing for an unknown user or album', async () => {
      const { sut, owner, album, inviterOf } = await setup();
      const unknown = randomUUID();

      await sut.record(album.id, owner.id, [unknown]);
      await sut.record(randomUUID(), owner.id, [owner.id]);

      expect(await inviterOf(unknown)).toBeUndefined();
    });

    it('does nothing for no users', async () => {
      const { sut, owner, album } = await setup();

      await expect(sut.record(album.id, owner.id, [])).resolves.toBeUndefined();
    });

    it('is removed with the inviter, the user or the album', async () => {
      const { sut, ctx, owner, album, inviterOf } = await setup();
      const { user: eve } = await ctx.newUser();
      const { user: finn } = await ctx.newUser();
      const { user: gus } = await ctx.newUser();
      await sut.record(album.id, gus.id, [eve.id]);
      await sut.record(album.id, owner.id, [finn.id]);

      await db.deleteFrom('user').where('id', '=', gus.id).execute();
      await db.deleteFrom('user').where('id', '=', finn.id).execute();

      expect(await inviterOf(eve.id)).toBeUndefined();
      expect(await inviterOf(finn.id)).toBeUndefined();

      await sut.record(album.id, owner.id, [eve.id]);
      await db.deleteFrom('album').where('id', '=', album.id).execute();
      expect(await inviterOf(eve.id)).toBeUndefined();
    });
  });
});
