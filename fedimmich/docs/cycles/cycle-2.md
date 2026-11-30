# Cycle 2

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Fork migrator, settings, Remote Content Cache index (2026-11-29)

Done, in `server/src/fedimmich/`: `migrator.ts` and its first migration,
`config.ts`, and the Remote Content Cache index with Postgres and
in-memory implementations sharing one contract test.

- The schema drift check does not report fork tables or their constraints,
  so `ignorePrefixes` was left alone.
- Settings are not read at startup yet. Cycle 3's startup checks must
  validate the cache directory: it exists or can be created, it is
  writable, it supports hard links, and it is outside the folders
  Immich's untracked-files check scans.
- `ageMs` comes from the database's clock. Cycle 3 compares it with the
  download timeout and never reads an application clock for it.
