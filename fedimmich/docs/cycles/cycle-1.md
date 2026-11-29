# Cycle 1

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## G1: local test run (2026-11-28)

The server's unit and medium tests run on the development machine (a
Raspberry Pi, arm64, 7.7 GB RAM). Full medium suite: 800 passed, 17
skipped by upstream, about 3 minutes, memory well within limits.

**Tooling is through mise.** The repo pins Node, pnpm and the rest in
`mise.toml`. Before medium tests pass, a fresh checkout needs:

- `git submodule update --init --depth 1 e2e/test-assets` (sample media
  for the exif tests).
- `mise run plugins`, which builds `@immich/sdk`, `@immich/plugin-sdk`
  and `@immich/plugin-core`. The server imports the plugin SDK, and the
  workflow tests load the core plugin.

Then `pnpm test` and `pnpm test:medium` from `server/`. Docker must be
running for medium tests. The CI workflow (cycle 6) needs the same steps.

## URI module, fetch interface, fake peer (2026-11-29)

Done, in `server/src/fedimmich/`: `uri.ts`, `fetch.ts`, `fake-peer.ts`,
with unit tests. Three things later cycles need:

- `fetch` always returns a length. The cache design's "when the peer gave
  one" is superseded; fix it when cycle 3 builds the downloader.
- A missing remote file is an error with `code === 'ENOENT'`. Cycle 4 must
  review the places in Immich that check that code.
- An avatar's `changed-at` is epoch milliseconds (`1764371000000.jpg`).
