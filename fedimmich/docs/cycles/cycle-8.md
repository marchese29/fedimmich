# Cycle 8

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Immich skips shadow users (2026-12-02)

Done. Epic 2 tasks 6, 7 and 9, in #12 and #13. Demo passed on the dev
stack with `fedimmich/demo/shadow-users.sql`: the album share picker lists
Bob (`b.example`) and not Carol (`c.example`), and adding Bob writes no
notification.

- `getList`, `getUserStats` and `getCount` skip shadow users (`notShadow`).
- Album invite, album update and cluster-group-request notifications are
  skipped for a shadow recipient: no in-app row and no email.
- `GET /albums/:id/share-candidates` lists local users and direct shadow
  users; the web share picker loads from it.

Things to know:

- **`ShadowUserRepository` is a `BaseService` dependency,** appended last
  to keep rebases quiet. `sync-sql.ts` registers it too, or `AuthService`
  fails to resolve and the script wipes `src/queries/`.
- **The OpenAPI spec and TypeScript SDK are regenerated** (no Java or
  Dart). Two generated upstream files now differ from upstream, so the
  Phase 4 rebase script must regenerate them after taking upstream's. CI's
  OpenAPI job fails on a stale copy.
