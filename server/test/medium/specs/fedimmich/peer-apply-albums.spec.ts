import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumUserRole } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import {
  P,
  T,
  albumDelete,
  albumLine,
  applied,
  memberDelete,
  memberLine,
  newApplySetup,
  skipped,
  stubSettings,
  unchanged,
  userDelete,
} from 'test/medium/specs/fedimmich/peer-apply.setup.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(stubSettings);

const setup = () => newApplySetup(db);

describe('album lines', () => {
  it('creates the album and records its home', async () => {
    const { apply, getAlbum, remoteAlbums } = setup();
    const id = randomUUID();

    expect(await apply(albumLine(id, { name: 'Sea', description: 'Waves' }))).toEqual([applied('album', id)]);

    expect(await getAlbum(id)).toMatchObject({
      albumName: 'Sea',
      description: 'Waves',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      albumThumbnailAssetId: null,
    });
    expect(await remoteAlbums.getHome(id)).toBe(P);
  });

  it('updates an album homed at the peer, and is unchanged the second time', async () => {
    const { apply, getAlbum } = setup();
    const id = randomUUID();
    await apply(albumLine(id));

    expect(await apply(albumLine(id, { name: 'Renamed' }))).toEqual([applied('album', id)]);
    const before = await getAlbum(id);
    expect(await apply(albumLine(id, { name: 'Renamed' }))).toEqual([unchanged('album', id)]);

    expect(before).toMatchObject({ albumName: 'Renamed' });
    expect(await getAlbum(id)).toEqual(before);
  });

  it("refuses a local album's ID", async () => {
    const { apply, ctx, getAlbum, remoteAlbums } = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Mine' });
    const before = await getAlbum(album.id);

    expect(await apply(albumLine(album.id, { name: 'Taken' }))).toEqual([
      skipped('album', album.id, 'album_not_homed_here'),
    ]);
    expect(await getAlbum(album.id)).toEqual(before);
    expect(await remoteAlbums.getHome(album.id)).toBeUndefined();
  });

  it("refuses another instance's album", async () => {
    const { apply, getAlbum, sut } = setup();
    const id = randomUUID();
    await sut.applyBatch(T, [albumLine(id)]);
    const before = await getAlbum(id);

    expect(await apply(albumLine(id, { name: 'Taken' }))).toEqual([skipped('album', id, 'album_not_homed_here')]);
    expect(await getAlbum(id)).toEqual(before);
  });

  it('keeps a thumbnail only when the asset is here', async () => {
    const { apply, ctx, getAlbum } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const [present, absent] = [randomUUID(), randomUUID()];

    await apply(
      albumLine(present, { thumbnailAssetId: asset.id }),
      albumLine(absent, { thumbnailAssetId: randomUUID() }),
    );

    expect(await getAlbum(present)).toMatchObject({ albumThumbnailAssetId: asset.id });
    expect(await getAlbum(absent)).toMatchObject({ albumThumbnailAssetId: null });
  });
});

describe('albumDelete lines', () => {
  it('removes an album homed at the peer', async () => {
    const { apply, getAlbum, newRemoteAlbum } = setup();
    const { albumId } = await newRemoteAlbum();

    expect(await apply(albumDelete(albumId))).toEqual([applied('albumDelete', albumId)]);
    expect(await getAlbum(albumId)).toBeUndefined();
  });

  it('skips a local album', async () => {
    const { apply, ctx, getAlbum } = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id });

    expect(await apply(albumDelete(album.id))).toEqual([skipped('albumDelete', album.id, 'album_not_homed_here')]);
    expect(await getAlbum(album.id)).toBeDefined();
  });
});

describe('member lines', () => {
  it('adds a local member and an owner from the peer, and is unchanged the second time', async () => {
    const { apply, ctx, getMembers, newShadow } = setup();
    const owner = await newShadow(P);
    const { user } = await ctx.newUser();
    const id = randomUUID();
    await apply(albumLine(id));

    expect(await apply(memberLine(id, owner.id, AlbumUserRole.Owner), memberLine(id, user.id))).toEqual([
      applied('member', owner.id),
      applied('member', user.id),
    ]);
    expect(await apply(memberLine(id, user.id))).toEqual([unchanged('member', user.id)]);
    expect(await getMembers(id)).toEqual(
      expect.arrayContaining([
        { userId: owner.id, role: AlbumUserRole.Owner },
        { userId: user.id, role: AlbumUserRole.Editor },
      ]),
    );
  });

  it('changes a role', async () => {
    const { apply, getMembers, newRemoteAlbum } = setup();
    const { albumId, member } = await newRemoteAlbum();

    expect(await apply(memberLine(albumId, member.id, AlbumUserRole.Editor))).toEqual([applied('member', member.id)]);
    expect(await getMembers(albumId)).toContainEqual({ userId: member.id, role: AlbumUserRole.Editor });
  });

  it("refuses a local album's members", async () => {
    const { apply, ctx, getMembers } = setup();
    const { user: owner } = await ctx.newUser();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    const before = await getMembers(album.id);

    expect(await apply(memberLine(album.id, user.id))).toEqual([skipped('member', user.id, 'album_not_homed_here')]);
    expect(await getMembers(album.id)).toEqual(before);
  });

  it('refuses a user that is not here', async () => {
    const { apply, getMembers, newRemoteAlbum } = setup();
    const { albumId } = await newRemoteAlbum();
    const before = await getMembers(albumId);
    const absent = randomUUID();

    expect(await apply(memberLine(albumId, absent))).toEqual([skipped('member', absent, 'user_missing')]);
    expect(await getMembers(albumId)).toEqual(before);
  });

  it("refuses to make a third instance's user or a local user the owner", async () => {
    const { apply, ctx, getMembers, newShadow } = setup();
    const third = await newShadow(T);
    const { user: local } = await ctx.newUser();
    const id = randomUUID();
    await apply(albumLine(id));

    expect(
      await apply(memberLine(id, third.id, AlbumUserRole.Owner), memberLine(id, local.id, AlbumUserRole.Owner)),
    ).toEqual([skipped('member', third.id, 'owner_not_from_home'), skipped('member', local.id, 'owner_not_from_home')]);
    expect(await getMembers(id)).toEqual([]);
  });

  it('refuses a second owner', async () => {
    const { apply, getMembers, newRemoteAlbum, newShadow } = setup();
    const { albumId, owner } = await newRemoteAlbum();
    const other = await newShadow(P);
    const before = await getMembers(albumId);

    expect(await apply(memberLine(albumId, other.id, AlbumUserRole.Owner))).toEqual([
      skipped('member', other.id, 'owner_not_from_home'),
    ]);
    expect(await getMembers(albumId)).toEqual(before);
    expect(before).toContainEqual({ userId: owner.id, role: AlbumUserRole.Owner });
  });
});

describe('memberDelete lines', () => {
  it('removes a member and keeps the album while a local member is left', async () => {
    const { apply, ctx, getAlbum, getMembers, newRemoteAlbum } = setup();
    const { albumId, member } = await newRemoteAlbum();
    const { user: second } = await ctx.newUser();
    await apply(memberLine(albumId, second.id));

    expect(await apply(memberDelete(albumId, member.id))).toEqual([applied('memberDelete', member.id)]);
    expect(await getAlbum(albumId)).toBeDefined();
    expect(await getMembers(albumId)).not.toContainEqual(expect.objectContaining({ userId: member.id }));
  });

  it('removes the album when the last local member goes', async () => {
    const { apply, getAlbum, newRemoteAlbum, newShadow } = setup();
    const { albumId, member } = await newRemoteAlbum();
    const third = await newShadow(T);
    await apply(memberLine(albumId, third.id));

    expect(await apply(memberDelete(albumId, member.id))).toEqual([applied('memberDelete', member.id)]);
    expect(await getAlbum(albumId)).toBeUndefined();
  });

  it('removes the album when the owner goes', async () => {
    const { apply, getAlbum, newRemoteAlbum } = setup();
    const { albumId, owner } = await newRemoteAlbum();

    expect(await apply(memberDelete(albumId, owner.id))).toEqual([applied('memberDelete', owner.id)]);
    expect(await getAlbum(albumId)).toBeUndefined();
  });

  it('is unchanged when the member is not there', async () => {
    const { apply, newRemoteAlbum } = setup();
    const { albumId } = await newRemoteAlbum();
    const absent = randomUUID();

    expect(await apply(memberDelete(albumId, absent))).toEqual([unchanged('memberDelete', absent)]);
  });

  it("refuses a local album's members", async () => {
    const { apply, ctx, getMembers } = setup();
    const { user: owner } = await ctx.newUser();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    await ctx.newAlbumUser({ albumId: album.id, userId: user.id });
    const before = await getMembers(album.id);

    expect(await apply(memberDelete(album.id, user.id))).toEqual([
      skipped('memberDelete', user.id, 'album_not_homed_here'),
    ]);
    expect(await getMembers(album.id)).toEqual(before);
  });
});

describe('userDelete lines', () => {
  it('remove the albums homed at the peer that the user owns, and no others', async () => {
    const { apply, ctx, getAlbum, newRemoteAlbum } = setup();
    const { albumId, owner, member } = await newRemoteAlbum();
    const { album: local } = await ctx.newAlbum({ ownerId: member.id });
    await ctx.newAlbumUser({ albumId: local.id, userId: owner.id });

    expect(await apply(userDelete(owner.id))).toEqual([applied('userDelete', owner.id)]);
    expect(await getAlbum(albumId)).toBeUndefined();
    expect(await getAlbum(local.id)).toBeDefined();
  });
});
