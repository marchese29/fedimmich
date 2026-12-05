# Cycle 17

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Part 1: applying albums and members (2026-12-04)

Done. `PeerAlbumHandlers` applies `album` and `member` lines, in medium
tests. A shadow album is an `album` row plus a `fedimmich_remote_album`
row keyed by home and the album's ID there.

- **`member` lines name the user's instance.** `userId` is the ID on the
  new `instance` field. Assets, links and thumbnails follow in part 2.
- **A skipped line writes nothing and is logged**; it never fails the
  pull.
- **Ownership is never moved.** An owner from another instance, a
  second owner, and a demoted owner are all skipped: Immich has no
  ownership transfer.
- **`updatedAt` alone does not rewrite an album**, since a home bumps it
  whenever a member is added.
