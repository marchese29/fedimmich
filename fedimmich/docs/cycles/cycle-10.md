# Cycle 10

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Instance identity and request signatures (2026-12-02)

Done. Epic 3 tasks 1–4.

- `FEDIMMICH_INSTANCE_NAME` names the instance; `FEDIMMICH_ALLOW_HTTP`
  is read but not used yet. With no name, `/.well-known/fedimmich` is a
  404 and no key is created.
- `signRequest`, `verifyRequest` and `readKeyId` in
  `fedimmich/signature.ts` implement this profile of RFC 9421:

  | Part | Value |
  |---|---|
  | Covered components | `@method`, `@target-uri`, plus `content-digest` when there is a body |
  | Parameters | `created`, `keyid` (the signer's instance name), `alg="ed25519"` |
  | Digest | `Content-Digest: sha-256=:<base64>:` (RFC 9530) |
  | Window | `created` at most 300 s old and at most 60 s ahead |

Things to know:

- **`http-message-signatures` is a new dependency,** in two upstream
  files: `server/package.json` and `pnpm-lock.yaml`. A lockfile
  conflict on rebase is fixed by rerunning `pnpm install`.
- **The time window is our code, not the library's.** The library's
  `maxAge` reads the system clock, and its `tolerance` widens both
  sides of the window.
- **`readKeyId` is async,** because it uses the library's own parsing.
