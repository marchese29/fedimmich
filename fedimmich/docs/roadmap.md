# fedimmich roadmap

Status: plan, 2026-11-27. Implements [design.md](design.md). Sizes are
rough estimates in days of focused work.

Total: roughly 6½ to 9½ weeks. The peer sync stream (epic 4) is the
largest unknown.

## Phase 1: Foundations

Testable on a single instance.

| # | Epic | Contents | Size |
|---|---|---|---|
| 1 | Storage resolver | Resolve `fedimmich://` paths through a fetch interface. On-disk LRU cache with pinning. Refuse writes and moves of remote paths; turn their deletes into cache evictions. Stream bulk reads past the cache. Tested against a fake peer. | 3–5 days |
| 2 | Shadow users | Federation tables. Direct and indirect shadow users, and turning indirect into direct when instances peer. `.invalid` emails. No sessions or API keys for shadow users. Admin endpoint guards. Skip notifications. Filter indirect shadow users from `GET /users`. | 3–4 days |
| 3 | Trust and transport | Instance keypair at a well-known URL. Signed requests (HTTP Message Signatures). WebFinger handles. Trusted-instance list in server config, with the mutual check. Versioned server-to-server API skeleton. | 3–4 days |

Demo: a hand-inserted remote asset appears in the web app, with bytes
served by the fake peer.

## Phase 2: Two instances, read-only

| # | Epic | Contents | Size |
|---|---|---|---|
| 0 | Test setup | Docker Compose with three instances (A, B, C) and seed users. Every later epic is tested against it. | 1–2 days |
| 4 | Peer sync stream | Own payload types. User directory and albums. Cursor held by the puller, poke plus slow poll, backfill. Guarded upserts, including the home instance's exception for its albums. Building shadow albums. | 1–2 weeks |
| 5 | Serving bytes and grants | `/federation/assets/<id>/<file>`. Issuing and checking album-scoped grants, including the issuer-is-home check. Live-photo video halves. Edited and original files. | 3–5 days |

Milestone 1: two admins list each other. Dan on A shares an album with
Bob on B, and Bob browses it in the unmodified mobile app.

## Phase 3: Collaboration

| # | Epic | Contents | Size |
|---|---|---|---|
| 6 | Writes | Server-to-server operations. Single routing point. Splitting multi-album requests. Publishing a local asset to the home instance before adding it. Comments and likes read from the home instance. | 1 week |
| 7 | Invites | Outbox with retries. Home-instance eligibility check. Per-album cross-instance invite setting. Album-scoped candidate list for the web share picker. Refusing shares to indirect shadow users. Three-instance end-to-end tests. | 4–6 days |
| 8 | Video streaming | Proxying real-time streaming sessions to the origin; caching segments. | 2–3 days |

Milestone 2: Bob contributes photos and comments. Bob invites Carol on C,
and she sees Bob's photos with no trust between B and C.

## Phase 4: Running the fork

- Our own CI workflow. GitHub Actions is currently disabled on the fork,
  because Immich's workflows need Immich's infrastructure.
- A scripted rebase onto each new Immich release.

About 2 days.

## Later

- Client stretch goals: marking remote content, filtering indirect
  shadow users in the mobile share picker.
- UI for the per-album invite setting.
- Per-user "hide me from other instances" setting.
