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

- **`upsert` writes through `Kysely<DB>`, not `UserRepository`,** so a
  rebase that changes the `user` table fails `tsc` here rather than at
  runtime.
- **Any unique violation retries once as an update,** not only the
  primary key's. A second failure, such as an email clash with a local
  user, surfaces as the original error.
- **A replaced avatar's cached file stays** until the size cap ages it
  out. Epic 4 evicts when an instance leaves the list.
- **`create` does not check the trusted list.** Indirect shadow users are
  created for unlisted instances.
