import { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { Mock } from 'vitest';
import { AlbumUserRole, AssetFileType, AssetOrder, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { PeerApplyRepository } from 'src/fedimmich/peer-apply.repository.js';
import { PeerApplyService } from 'src/fedimmich/peer-apply.service.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { CursorType, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowAvatar, ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';

/** This instance, the peer pulled from, a trusted third instance and an untrusted one. */
export const L = 'l.example';
export const P = 'p.example';
export const T = 't.example';
export const U = 'u.example';

export const stubSettings = () => {
  vi.unstubAllEnvs();
  vi.stubEnv('FEDIMMICH_INSTANCE_NAME', L);
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', `${P},${T}`);
};

let ackCount = 0;

/** An ack whose v7-shaped UUID grows with each call. */
export const nextAck = (type: CursorType) =>
  toAck(type, `019b7a2c-8000-7000-8000-${(++ackCount).toString(16).padStart(12, '0')}`);

export const userLine = (id: string, instance: string, name = 'Name', extra: Record<string, unknown> = {}) => ({
  type: 'user',
  data: { id, instance, name, deletedAt: null, ...extra },
  ack: instance === P ? nextAck('user') : undefined,
});

export const userDelete = (userId: string) => ({ type: 'userDelete', data: { userId }, ack: nextAck('userDelete') });

export const albumLine = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'album',
  data: {
    id,
    name: 'Trip',
    description: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    thumbnailAssetId: null,
    isActivityEnabled: true,
    order: AssetOrder.Desc,
    ...extra,
  },
  ack: nextAck('album'),
});

export const albumDelete = (albumId: string) => ({
  type: 'albumDelete',
  data: { albumId },
  ack: nextAck('albumDelete'),
});

export const memberLine = (albumId: string, userId: string, role = AlbumUserRole.Editor) => ({
  type: 'member',
  data: { albumId, userId, role },
  ack: nextAck('member'),
});

export const memberDelete = (albumId: string, userId: string) => ({
  type: 'memberDelete',
  data: { albumId, userId },
  ack: nextAck('memberDelete'),
});

/** An asset whose files are at `origin`, with a preview, no EXIF and no edits. */
export const assetLine = (id: string, ownerId: string, origin = P, extra: Record<string, unknown> = {}) => ({
  type: 'asset',
  data: {
    id,
    ownerId,
    type: AssetType.Image,
    originalPath: `fedimmich://${origin}/${id}/original.jpg`,
    originalFileName: 'photo.jpg',
    checksum: randomBytes(20).toString('base64'),
    checksumAlgorithm: ChecksumAlgorithm.sha1File,
    thumbhash: null,
    fileCreatedAt: '2026-01-01T00:00:00.000Z',
    fileModifiedAt: '2026-01-01T00:00:00.000Z',
    localDateTime: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-02T00:00:00.000Z',
    duration: null,
    width: 10,
    height: 20,
    visibility: AssetVisibility.Timeline,
    deletedAt: null,
    livePhotoVideoId: null,
    isEdited: false,
    files: [
      {
        type: AssetFileType.Preview,
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
        path: `fedimmich://${origin}/${id}/preview.jpg`,
      },
    ],
    exif: null,
    edits: [],
    ...extra,
  },
  ack: nextAck('assetCreate'),
});

export const linkLine = (albumId: string, assetId: string) => ({
  type: 'link',
  data: { albumId, assetId },
  ack: nextAck('link'),
});

export const linkDelete = (albumId: string, assetId: string) => ({
  type: 'linkDelete',
  data: { albumId, assetId },
  ack: nextAck('linkDelete'),
});

export const applied = (type: string, id?: string) => ({ type, id, outcome: 'applied' });
export const unchanged = (type: string, id?: string) => ({ type, id, outcome: 'unchanged' });
export const skipped = (type: string, id: string | undefined, reason: string) => ({
  type,
  id,
  outcome: 'skipped',
  reason,
});

export const newApplySetup = (db: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const shadowUsers = new ShadowUserRepository(db);
  const remoteAlbums = new RemoteAlbumRepository(db);
  const cursors = new PeerCursorRepository(db);
  const evict: Mock<(path: string) => Promise<void>> = vi.fn();
  const sut = new PeerApplyService(
    new PeerApplyRepository(db),
    shadowUsers,
    remoteAlbums,
    cursors,
    { evict } as unknown as Resolver,
    LoggingRepository.create(),
  );

  /** Applies the lines from P and a closing ack; returns the lines' outcomes. */
  const apply = async (...lines: unknown[]) => {
    const outcomes = await sut.applyBatch(P, [...lines, { type: 'ack', data: {}, ack: nextAck('complete') }]);
    return outcomes.slice(0, -1);
  };

  const getUser = (id: string) => db.selectFrom('user').selectAll().where('id', '=', id).executeTakeFirst();

  const getAlbum = (id: string) => db.selectFrom('album').selectAll().where('id', '=', id).executeTakeFirst();

  const getAsset = (id: string) => db.selectFrom('asset').selectAll().where('id', '=', id).executeTakeFirst();

  const getMembers = (albumId: string) =>
    db.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', albumId).orderBy('userId').execute();

  const newShadow = async (instance: string, name = 'Shadow', avatar?: ShadowAvatar) => {
    const userId = randomUUID();
    await shadowUsers.upsert({ instance, userId, name, avatar });
    return (await getUser(userId))!;
  };

  /** An album homed at P, owned by a shadow user of P, with a local member. */
  const newRemoteAlbum = async () => {
    const owner = await newShadow(P);
    const { user: member } = await ctx.newUser();
    const albumId = randomUUID();
    await apply(
      albumLine(albumId),
      memberLine(albumId, owner.id, AlbumUserRole.Owner),
      memberLine(albumId, member.id, AlbumUserRole.Viewer),
    );
    return { albumId, owner, member };
  };

  return {
    ctx,
    db,
    sut,
    shadowUsers,
    remoteAlbums,
    cursors,
    evict,
    apply,
    getUser,
    getAlbum,
    getAsset,
    getMembers,
    newShadow,
    newRemoteAlbum,
  };
};
