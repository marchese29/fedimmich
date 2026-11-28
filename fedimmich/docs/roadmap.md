# fedimmich roadmap

Status: plan, 2026-11-27. Implements [design.md](design.md). Sizes are
rough estimates in days of focused work.

Total: roughly 7½ to 10½ weeks. The peer sync stream (epic 4) is the
largest unknown.

## Phase 1: Foundations

Testable on a single instance.

| # | Epic | Contents | Size |
|---|---|---|---|
| 1 | Storage resolver | Resolve `fedimmich://` paths through a fetch interface. On-disk LRU cache with pinning. Refuse writes and moves of remote paths; turn their deletes into cache evictions. Stream bulk reads past the cache. Exclude remote assets from every job and integrity query. Tested against a fake peer. | 4–6 days |
| 2 | Shadow users | Federation tables. Direct and indirect shadow users, and turning indirect into direct when instances peer. `.invalid` emails. No sessions or API keys for shadow users. Admin endpoint guards. Skip notifications. Filter indirect shadow users from `GET /users`. Refuse shadow users as partners, in person sharing and in cluster-group requests, and hide them from those pickers. Avatar URIs in `profileImagePath`. | 4–5 days |
| 3 | Trust and transport | Instance keypair at a well-known URL. Signed requests (HTTP Message Signatures). WebFinger handles. Trusted-instance list in server config, with the mutual check. Versioned server-to-server API skeleton. | 3–4 days |

Demo: a hand-inserted remote asset appears in the web app, with bytes
served by the fake peer.

### Epic 1 tasks

About 6 days. Tasks 1 to 4 are new files only. Tasks 5 to 9 change
Immich code (paths relative to `server/src/`). Order: 1 to 5 in
sequence, then 6 to 9 in any order.

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | URI module | Parse and build `fedimmich://peer/asset-id/file.ext` and the avatar form `fedimmich://peer/user/user-id/changed-at.ext`. `isRemote(path)`. | ½ day |
| 2 | Fetch interface and fake peer | `fetch(uri, range?)` returning a stream and length. A directory-backed fake for tests. | ½ day |
| 3 | Disk cache | LRU with a size cap. Pin counts. Atomic writes. One fetch per URI when two requests miss together. | 1–1½ days |
| 4 | Resolver | `resolve(path)` returns a local path and a release handle; local paths pass through. `openStream(path)` skips the cache. | ½ day |
| 5 | Read path | Resolve in `sendFile` (`utils/file.ts`), holding the pin until the response closes, and in the read methods of `storage.repository.ts`. Delivers the demo. | 1 day |
| 6 | Write guards | `storage.repository.ts` rejects create, overwrite, rename, copy-to and utimes on remote paths; `unlink` becomes a cache eviction. `StorageCore.moveFile` returns early for remote paths. | ½ day |
| 7 | Bulk reads | Album zip (`services/download.service.ts`) and copy-to-library stream past the cache. | ½ day |
| 8 | Processing repositories | `media`, `metadata` and `machine-learning` repositories reject remote paths with a clear error. | ½ day |
| 9 | Job predicates | One "not remote" predicate on the `streamFor*` queries in `repositories/asset-job.repository.ts` (all but `streamForDeletedJob`, which must still reach remote rows) and on the asset and file streams in `repositories/integrity.repository.ts`, forced or not. Cache directory outside the folders the untracked-files check scans. A test per query that a remote asset is not selected. | 1 day |

Notes:

- **Job predicates are not optional.** Non-forced runs select remote
  assets on rows the origin legitimately lacks, and nightly thumbnails
  do so unattended. Metadata extraction would overwrite synced EXIF
  with blanks. Details in the design, under Processing.

- **Serving bypasses the storage repository.** Every file-serving
  controller goes through `sendFile`, which is a plain function, so the
  resolver is passed in as an argument, as the logger is.
- **Storage template migration** selects remote assets and would create
  a library folder and a move-history row before the rename is refused.
  The early return in `moveFile` (`cores/storage.core.ts`) covers every
  move: originals, sidecars, thumbnails and encoded videos.
- **The write-guard error must not carry the code `EXDEV`.** `moveFile`
  treats that code as "different disk" and falls back to copying, which
  would copy the cached file into the local library.
- **Processing repositories reject instead of resolving.** Derived files
  are never recomputed off the origin instance, so a job reaching one
  of these with a remote path is a bug and should fail loudly.

## Phase 2: Two instances, read-only

| # | Epic | Contents | Size |
|---|---|---|---|
| 0 | Test setup | Docker Compose with three instances (A, B, C) and seed users. Every later epic is tested against it. | 1–2 days |
| 4 | Peer sync stream | Own payload types. User directory and albums. Cursor held by the puller, poke plus slow poll, backfill. Guarded upserts, including the home instance's exception for its albums, checked against the `owner` row in `album_user`. Building shadow albums. Skipping and logging duplicate-checksum assets. Refusing shared links to shadow albums until epic 9. | 1–2 weeks |
| 5 | Serving bytes and grants | `/federation/assets/<id>/<file>`. Issuing and checking album-scoped grants, including the issuer-is-home check. Live-photo video halves. Edited and original files. `/federation/users/<id>/avatar`: open to peers, and to grant holders when the person is a member of the grant's album. | 4–6 days |

Milestone 1: two admins list each other. Dan on A shares an album with
Bob on B, and Bob browses it in the unmodified mobile app.

## Phase 3: Collaboration

| # | Epic | Contents | Size |
|---|---|---|---|
| 6 | Writes | Server-to-server operations. Single routing point. Splitting multi-album requests. Publishing a local asset to the home instance before adding it. Comments and likes read from the home instance. | 1 week |
| 7 | Invites | Outbox with retries. Home-instance eligibility check. Per-album cross-instance invite setting. Album-scoped candidate list for the web share picker. Refusing shares to indirect shadow users. Three-instance end-to-end tests. | 4–6 days |
| 8 | Video streaming | Proxying real-time streaming sessions to the origin; caching segments. | 2–3 days |
| 9 | Public links | Per-album setting on the home instance: nobody, owner only, or owner and editors. Registering a link with the home before creating it locally. The home's list of links. Revoking, and deleting links when the setting tightens. Uploads through a link routed as album writes. | 3–4 days |

Milestone 2: Bob contributes photos and comments. Bob invites Carol on C,
and she sees Bob's photos, name and avatar with no trust between B and C.

## Phase 4: Running the fork

- Our own CI workflow. GitHub Actions is currently disabled on the fork,
  because Immich's workflows need Immich's infrastructure. Built first
  (cycle 1), because every later cycle ends on passing tests.
- A scripted rebase onto each new Immich release. The first one past
  `v3.4.2` picks up `getDownloadFile`; remote paths must take its
  `originalFileName` branch (see the design, under Resolver).

About 2 days.

## Cycles

The work is done in plan-then-implement cycles, in this order. Each
cycle gets its own plan, written when it starts.

**Everything past Epic 1 (cycle 5 onward) is speculative.** Only Epic 1
has a task breakdown. The later cycles are a first guess at how those
epics split; expect their scope, order and sizes to change as each
epic is broken down.

How the cycles are cut:

- **New code under `fedimmich/` is batched.** Mistakes there are cheap
  and contained.
- **Edits to Immich files are kept small.** Each one is a future rebase
  conflict, and the diff review is the main check on it.
- **Every cycle ends at something that runs:** passing tests or a demo.
- **Three to four days at most.**

"Immich code" says how much of the cycle edits upstream files.

| # | Epic | Scope | Immich code | Ends when | Size |
|---|---|---|---|---|---|
| 1 | Phase 4 | Our own CI workflow: server tests on every push. | None | A push runs the tests | 1 day |
| 2 | 1 | Tasks 1–4: URI module, fetch interface and fake peer, disk cache, resolver. | None | Resolver tests pass against the fake peer | 3 days |
| 3 | 1 | Task 5: read path. | Small, central | Phase 1 demo: a hand-inserted remote asset shows in the web app | 1 day |
| 4 | 1 | Tasks 6–9: write guards, bulk reads, processing rejects, job predicates. | Many small edits | A test per guard and per query | 2½ days |
| 5 | 2 | Federation tables. Creating direct and indirect shadow users, and promoting indirect to direct. `.invalid` emails. Avatar URIs. | Migration only | Shadow users can be created and promoted in tests | 2 days |
| 6 | 2 | Guards: no sessions or API keys, admin endpoints, notifications, `GET /users`, partners, person sharing, cluster groups. | Many small edits | A test per entry point | 2½ days |
| 7 | 3 | Keypair and well-known URL. Signed requests. WebFinger. Trusted-instance list and the mutual check. Versioned API skeleton. | Config only | Two keypairs exchange a signed, version-checked request in tests | 3–4 days |
| 8 | 0 | Docker Compose with instances A, B and C, and seed users. | None | Three instances start, peered, and answer a signed ping | 1–2 days |
| 9 | 4 | Stream, serving side: payload types, queries for the directory and albums, scope by the peer's shadow users, deletes. | Little | A test reads A's stream and sees the right rows | 3–4 days |
| 10 | 4 | Stream, pulling side: cursor, guarded upserts, shadow users from the directory, shadow albums, duplicate-checksum skip, refusing shared links. | Little | An album shared on A appears on B in the web app, without images | 3–4 days |
| 11 | 4 | Poke, slow poll, backfill. Removing an album when its last local member leaves. | Little | Changes on A reach B with no manual pull | 2–3 days |
| 12 | 5 | Asset-serving endpoint. Issuing and checking grants. The real fetch behind the resolver. Edited and original files, live-photo video halves. | Little | Milestone 1 | 3–4 days |
| 13 | 5 | Fetching through a grant between non-peers. Avatar endpoint, both cases. Membership is seeded by hand. | None | C shows Bob's photo and avatar with B and C not peered | 1–2 days |
| 14 | 6 | Server-to-server write operations on the home instance. | None | Signed calls from a test change an album on A | 2 days |
| 15 | 6 | The single routing point. Splitting `PUT /albums/assets`. Publishing a local asset before adding it. | Central | Bob adds a photo to Dan's album from the unmodified mobile app | 2–3 days |
| 16 | 6 | Comments and likes read from the home instance. | Small | Bob comments, and Dan sees it | 1 day |
| 17 | 7 | Outbox with retries. Home-instance eligibility check. Invite setting. Refusing shares to indirect shadow users. | Small | Milestone 2, with three-instance end-to-end tests | 3 days |
| 18 | 7 | Album-scoped candidate list for the web share picker. | Web | The picker for a remote album lists only eligible users | 1–2 days |
| 19 | 9 | Public links: setting, registering, listing, revoking. | Small | Bob's link works, and Dan can list and revoke it | 3–4 days |
| 20 | 8 | Proxying real-time streaming sessions; caching segments. | Small | A remote video plays through real-time streaming | 2–3 days |
| 21 | Phase 4 | Scripted rebase onto a new Immich release. | None | A rebase onto the next release passes CI | 1 day |

Cycles 3 and 15 are the two to review most closely. Each puts one
decision in the path of every request: where files are read, and where
album writes go.

## Later

- Client stretch goals: marking remote content, filtering indirect
  shadow users in the mobile share picker.
- UI for the per-album invite and public-link settings, and for the
  owner's list of links.
- Partners, person sharing and cluster groups across instances.
- Per-user "hide me from other instances" setting.
