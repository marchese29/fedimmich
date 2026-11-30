# Cycle 3

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Cache files and resolver (2026-11-29)

Done, in `server/src/fedimmich/`: `remote-content-cache.ts`,
`cache-directory.ts` and `resolver.ts`. Cross-process waiting was
dropped, so `takeOver` and the download timeout setting are gone; see
cache-design, Decisions, 3.

- `checkCacheDirectory(dir, mediaLocation)` exists and is tested, but
  nothing calls it. Cycle 4 calls it at startup, with
  `resolveRemoteContentCacheDir`.
- Cycle 4's `sendFile` uses `Resolver.acquire(path)`, which returns
  `{ path, release() }`. It must call `release` when the response
  finishes. Local paths get a no-op `release`.
