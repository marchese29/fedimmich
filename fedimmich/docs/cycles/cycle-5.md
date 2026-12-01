# Cycle 5

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Write guards, bulk reads, processing rejects, job predicates (2026-11-30)

Done. Remote (`fedimmich://`) paths no longer reach code that expects a
local file.

- `StorageRepository` takes an optional `Resolver`. Its file methods throw
  `RemotePathError` (`EFEDIMMICHREMOTE`) for a remote path, `realpath` passes
  one through, and `unlink` evicts the cache entry. `moveFile` returns early.
- The media, metadata and machine-learning repositories reject remote paths
  before any `try`, so the swallowing ones still fail loudly.
- Ten job streams in `asset-job.repository.ts` and the integrity streams
  skip remote rows (`notRemote`). `streamForDeletedJob` is untouched so a
  trashed remote asset is still purged. SQL regenerated.
- The album zip appends remote files one at a time: archiver reads an
  appended stream at once, so each is appended after the previous entry is
  written.

"Copy to library" has no code in v3.4.2 (`AssetService.copy` never copies
original bytes), so there was nothing to guard.

Demo passed on the dev stack with `fedimmich/demo/remote-asset.sql` and
the fake peer: thumbnail and metadata "All" runs left the remote asset's
EXIF alone, the album zip held the peer's original byte for byte without a
cache row, and a permanent delete evicted its cache row and file.

Other asset streams reviewed and left alone: `getDeletedIds` (must reach
remote rows), `library.repository.ts` `streamAssetIds` (by library),
`download.repository.ts` (user-requested), `getAllFaces` (no face rows for
remote assets in phase 1).
