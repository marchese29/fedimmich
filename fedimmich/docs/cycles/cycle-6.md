# Cycle 6

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## CI workflow (2026-12-01)

Done. `.github/workflows/fedimmich.yml` runs on pull requests, pushes to
`main` and manual dispatch:

- **Test & Lint Server**: `//server:ci-unit` (Prettier, full eslint, tsc,
  unit tests). About 3½ minutes.
- **Medium Tests (Server)**: `//server:ci-medium`, with the
  `e2e/test-assets` submodule. About 4½ minutes.
- **SQL Up To Date**: migrates a Postgres service, runs `//:sql`, and fails
  on any diff under `server/src/queries`. About 2 minutes.

Things to know:

- **Upstream workflows are disabled through the API**, not deleted, so
  rebases don't conflict. A rebase that adds a workflow brings it in
  active; disable it with `gh workflow disable`.
- **mise is pinned to upstream's version (`2026.10.5`).** Newer mise wants
  a lockfile checksum for every monorepo tool, and `mobile`'s flutter has
  none, so setup fails.
- The first full Prettier run flagged 9 fork files; they are formatted.
  Locally only changed files are linted, so CI is the first full check.
