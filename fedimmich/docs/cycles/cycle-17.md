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

## Part 2: applying assets and links (2026-12-04)

Done; cycle complete. `PeerAssetHandlers` applies `asset` and `link`
lines. A medium test streams a peer's shared album with a photo and a
live photo, applies it here, and Immich's album and timeline services
return it. Applying it again moves no `updateId`.

- **Asset, link and thumbnail IDs name their instance**, as members
  do: `ownerInstance` on `asset`, `assetInstance` on `link`,
  `thumbnailAssetInstance` on `album`. A remote asset is keyed by its
  owner's instance and its ID there (`fedimmich_remote_asset`).
- **An unchanged asset line writes nothing**: a hash of the applied
  line is stored with the remote asset. A changed line rewrites the
  asset, EXIF, files and edits whole, through Immich's own
  repositories constructed over the pull's transaction. Edits get
  local IDs, and Immich's triggers keep `isEdited`.
- **Cycle 17a** moves shadow users and remote albums to the same
  approach.
- **Repeated files or edit sequences fail the line's schema**, since
  Postgres would refuse them and fail the batch.
- **Thumbnail gap**: Immich clears a thumbnail that is not in the album
  whenever the album is read, so a read between an `album` line and
  its `link` lines drops a mirrored thumbnail until the next change.
- **Immich's timeline only shows assets with an EXIF row.** A home that
  sends `exif: null` for an asset leaves it out of this instance's
  timeline.
- **For cycle 18**: delete lines still carry bare IDs, and need the
  instance field too. An audit row can name a shadow user or remote
  asset that is already gone.

## Cycle 17a: writing through Immich's repositories (2026-12-05)

Done. Shadow users and remote albums are written through Immich's
`UserRepository`, `ClusterGroupRepository`, `AlbumRepository` and
`AlbumUserRepository`, over the pull's transaction.

- **The owner is on the `album` line.** Immich's `AlbumRepository.create`
  refuses an album without an owner, and an owner arriving later as a
  `member` line could be skipped. An album line whose owner is not held,
  or is not the held album's owner, is skipped.
- **No stored hash here.** Each comparison is small, and a hash would
  change the email and avatar handling.
- **An ownerless album from before this change** keeps no owner: its
  `album` and owner `member` lines are skipped. Dev data only.
