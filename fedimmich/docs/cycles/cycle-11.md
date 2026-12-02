# Cycle 11

Scope in [roadmap.md](../roadmap.md), under Phase 1 cycles.

## Peer keys, peer client and federation guard (2026-12-02)

Done. Epic 3 tasks 5–7.

- `PeerKeyRepository` keeps other instances' keys in
  `fedimmich_peer_key`, shared by every process, with no memory cache.
  At most one fetch attempt per instance per 60 s across the cluster,
  first fetch or refetch.
- `PeerClient.call()` signs and sends a request to an instance on the
  list. `FederationGuard` admits a signed request from one, retrying
  once with a refetched key.
- Routes are under `/api/federation/v1/`. Refusals are
  `{ message, code }`:

  | Case | Status | `code` |
  |---|---|---|
  | This instance has no name | 404 | none |
  | Unsigned, signature fails, or key cannot be fetched | 401 | `bad_signature` |
  | Caller not on the list | 403 | `not_listed` |
  | First segment is not `v1` | 400 | `unsupported_version` |
  | Unknown path under `v1` | 404 | none |

- `GET /api/admin/fedimmich/hello/:instance` (admin) makes this
  instance call another's hello route.

Things to know:

- **Two servers with different keys have not talked yet.** The
  loopback spec has one instance call itself. The real exchange is
  epic 0's first spec, through the admin hello trigger.
- **A replaced key is picked up after up to 60 s,** because of the
  fetch limit.
- **Only JSON bodies are signed and checked.** The raw body is kept for
  `/api/federation/` paths only, by a `verify` hook on the JSON parser
  in `app.common.ts`.
