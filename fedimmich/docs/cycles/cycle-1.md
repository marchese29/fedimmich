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
