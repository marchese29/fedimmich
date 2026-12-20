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
  peerCursorRepository: PeerCursorRepository,
  peerUserHandlers: PeerUserHandlers,
  peerAlbumHandlers: PeerAlbumHandlers,
  peerAssetHandlers: PeerAssetHandlers,
  peerEffectRunner: PeerEffectRunnerLike,
) =>
  new PeerSyncApplier(
    db,
    peerCursorRepository,
    {
      user: peerUserHandlers.user,
      userDelete: peerUserHandlers.userDelete,
      album: peerAlbumHandlers.album,
      albumDelete: peerAlbumHandlers.albumDelete,
      member: peerAlbumHandlers.member,
      memberDelete: peerAlbumHandlers.memberDelete,
      asset: peerAssetHandlers.asset,
      assetDelete: peerAssetHandlers.assetDelete,
      link: peerAssetHandlers.link,
      linkDelete: peerAssetHandlers.linkDelete,
    },
    peerEffectRunner,
  );
