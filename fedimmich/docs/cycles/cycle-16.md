# Cycle 16

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Applying users (2026-12-03)

Done. Epic 4, task 5. `PeerUserHandlers` applies `user` and `userDelete`
lines through `PeerSyncApplier`, so a peer's directory becomes shadow
users, in medium tests. Nothing calls it outside tests until the pull
job.

- **Email** is the name's slug at the instance's host under `.invalid`,
  or the handle under `.invalid` when the slug is empty or taken. The
  handle is built in `ShadowUserRepository.upsert`, not passed in.
- **Soft delete is mirrored**: a `user` line's `deletedAt` is written to
  the shadow user.
- **An unchanged row is not rewritten**, so a full pull does not re-sync
  every shadow user to local clients.
- **Departed instances moved out**, to epic 4 task 13 and cycle 21.

Notes for later cycles:

- **Known gap:** Immich's user-delete job is not shadow-aware, so it
  hard-deletes a soft-deleted shadow user after this instance's delay.
- **Cycle 18** cleans up when a deleted user owns a shadow album.
- **Cycle 19** takes cycle 14's note on streaming in `PeerClient`.
