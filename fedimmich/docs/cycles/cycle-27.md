# Cycle 27

Scope in [roadmap.md](../roadmap.md), cleanup row 27.

## One client method per route (2026-12-09)

- **Callers write `client.forInstance(peer).avatar(userId)`.** `call`,
  `stream` and `bytes` are private, and no federation path or method is
  named outside `peer-client.ts`.
- **A malformed hello, grant hello or grant is a `PeerResponseError`,**
  so the admin routes answer 400 for one. Unknown fields are dropped.
- **`sync` does not validate its lines.** The applier already checks
  each one against its schema.
- **`POST /hello` (echo) has no client method.** No production code
  calls it. The loopback spec signs that request itself.
