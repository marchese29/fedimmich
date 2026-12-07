import { Kysely } from 'kysely';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import type { PeerEffectRunnerLike } from 'src/fedimmich/peer-effect-runner.js';
import { PeerSyncApplier } from 'src/fedimmich/peer-sync-applier.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { DB } from 'src/schema/index.js';

export const createPeerSyncApplier = (
  db: Kysely<DB>,
  cursors: PeerCursorRepository,
  users: PeerUserHandlers,
  albums: PeerAlbumHandlers,
  assets: PeerAssetHandlers,
  effects: PeerEffectRunnerLike,
) =>
  new PeerSyncApplier(
    db,
    cursors,
    {
      user: users.user,
      userDelete: users.userDelete,
      album: albums.album,
      albumDelete: albums.albumDelete,
      member: albums.member,
      memberDelete: albums.memberDelete,
      asset: assets.asset,
      link: assets.link,
      linkDelete: assets.linkDelete,
    },
    effects,
  );
