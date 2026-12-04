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
- **Shadow users get local IDs** (from review). The federation row holds
  the remote ID, unique per instance, and the handle and avatar URI use
  it. No ID can collide, so the refusal path is gone. Albums and assets
  follow in cycles 17 and 18, which grew by a day and a half day.
- **Lines name a shadow user by instance and remote ID.** `user`
  lines did already; `member` and `memberDelete` lines gain `instance`,
  and asset lines gain `ownerInstance`. A local user is named by this
  instance and its own ID.
- **`upsert` and `delete` take the caller's transaction** and refuse to
  run outside one.

Notes for later cycles:

- **Known gap:** Immich's user-delete job is not shadow-aware, so it
  hard-deletes a soft-deleted shadow user after this instance's delay.
- **Cycle 17:** an asset line's `id` and `livePhotoVideoId` are still
  the local IDs of a remote asset; they change with the remote-asset
  table.
- **Cycle 18:** a `memberDelete` for a shadow user whose row is already
  gone falls back to the local ID, which matches nothing on the
  receiver, so the member stays there.
- **Cycle 18** cleans up when a deleted user owns a shadow album.
- **Cycle 19** takes cycle 14's note on streaming in `PeerClient`.
