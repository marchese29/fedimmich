# Cycle 9

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Shadow-user guards (2026-12-01)

Done. Epic 2 tasks 4, 5 and 8. `BaseService.requireNotShadow` refuses a
shadow user with a 400 at 10 call sites in 7 Immich services:

- No session or API key: `createLoginResponse` (password, OAuth and
  passkey login), `SessionService.create`, `ApiKeyService.create`.
- Admin writes: `UserAdminService` `update`, `delete`, `restore`,
  `updatePreferences`, and the CLI's `grantAdminAccess`. Reads are left
  alone.
- Sharing: partners and cluster-group requests.

Things to know:

- **Person sharing needs no guard.** A shadow user is never in the
  sharer's cluster group, so the existing check refuses it; a medium test
  pins this.
- **Medium specs always get a real `ShadowUserRepository`.**
  `newMediumService` supplies it when a spec does not list it, so the
  guards work in upstream specs without editing them.
