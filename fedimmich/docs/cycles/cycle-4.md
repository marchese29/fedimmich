# Cycle 4

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Read path (2026-11-30)

Done. `sendFile` takes an optional `Resolver`, passed by the five
client-read call sites (asset media, asset files, avatars). The
resolver and a startup check of the cache directory are providers in
`server/src/fedimmich/providers.ts`. `FEDIMMICH_FAKE_PEER_DIR` selects
the directory-backed fake peer; unset, every remote fetch is `ENOENT`.

Cycle 1 asked for a review of the `ENOENT` checks. With resolution in
`sendFile` only, a peer's `ENOENT` reaches just `sendFile`'s catch,
which answers 404. The other checks (`transcoding.service.ts`,
`integrity.service.ts`, `storage.repository.ts` `unlink`,
`library.service.ts`) never see a remote path once cycle 5 lands.

Cycle 5 makes the storage repository's read methods reject remote paths.

Demo: `fedimmich/demo/remote-asset.sql`.
