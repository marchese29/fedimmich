# Cycle 7

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Shadow users (2026-12-01)

Done. Epic 2 tasks 1 to 3, all in `server/src/fedimmich/`; no Immich file
is edited:

- `FEDIMMICH_TRUSTED_INSTANCES` (comma-separated, `host` or `host:port`,
  validated with `isValidPeer`). A change needs a restart.
- `ShadowUserRepository` (`get`, `isShadow`, `isIndirect`, `upsert`) over
  `fedimmich_shadow_user`, provided in `fedimmich/providers.ts` for cycles
  8 and 9.
- Decisions that changed the roadmap's wording: handles carry no port; the
  caller passes the avatar's extension with its change time; an overlapping
  user ID is refused (design doc, Rules).

Things to know:

- **`upsert` writes `cluster_group` and `user` with Kysely in its own
  transaction,** as Immich repositories do with tables they share (e.g.
  `stack.repository.ts`). An injected repository would run outside the
  transaction. Typed against `DB`, so a rebase that changes `user` fails
  `tsc`. `createUser` is avoided: it needs an admin and emits `UserCreate`.
- **Concurrent upserts of one ID queue on an advisory lock** keyed on the
  ID, then read and write. A row that does not exist yet cannot be locked
  with `FOR UPDATE`.
- **Handles are parsed by `parseHandle` in `uri.ts`** (RFC 7565 userpart,
  no port), for WebFinger in epic 3 to reuse.
- **A replaced avatar's cached file stays** until the size cap ages it
  out. Epic 4 evicts when an instance leaves the list.
- **`create` does not check the trusted list.** Indirect shadow users are
  created for unlisted instances.

## Upstream flake (2026-12-02)

Immich's `test/medium/specs/sync/sync-album-user.spec.ts` ("should detect
and sync a new shared user") fails now and then in CI. It expects two
album-user rows in insert order, but when both `updateId`s (UUIDv7) land
in the same millisecond, their order is random. A rerun passes. Not ours
to fix in the fork.
