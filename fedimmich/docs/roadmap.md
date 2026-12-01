# fedimmich roadmap

Status: plan, 2026-11-28. Implements [design.md](design.md) and
[cache-design.md](cache-design.md). Sizes are rough estimates in days of
focused work.

Total: roughly 8½ to 11½ weeks. The peer sync stream (epic 4) is the
largest unknown.

## Phase 1: Foundations

Testable on a single instance. This is the current phase; its cycles
are under Cycles.

| # | Epic | Contents | Size |
|---|---|---|---|
| G | Fork groundwork | The server's tests running locally. A migrator for the fork's own tables. The fork's first settings in server config. Every later epic builds on these. | 1–2 days |
| 1 | Storage resolver | Resolve `fedimmich://` paths through a fetch interface. A size-capped on-disk cache with its index in Postgres. Refuse writes and moves of remote paths; turn their deletes into cache evictions. Stream bulk reads past the cache. Exclude remote assets from every job and integrity query. Tested against a fake peer. | 7–8 days |
| 2 | Shadow users | Federation tables. Direct and indirect shadow users, and turning indirect into direct when instances peer. `.invalid` emails. No sessions or API keys for shadow users. Admin endpoint guards. Skip notifications. Filter indirect shadow users from `GET /users`. Refuse shadow users as partners, in person sharing and in cluster-group requests, and hide them from those pickers. Avatar URIs in `profileImagePath`. | 4–5 days |
| 3 | Trust and transport | Instance keypair at a well-known URL. Signed requests (HTTP Message Signatures). WebFinger handles. Trusted-instance list in server config, with the mutual check. Versioned server-to-server API skeleton. | 3–4 days |

Demo: a hand-inserted remote asset appears in the web app, with bytes
served by the fake peer.

CI is also built in this phase, after epic 1. See Phase 4.

### Epic G tasks

| # | Task | Contents | Size |
|---|---|---|---|
| G1 | Local test run | Install the server's dependencies. Run one existing unit test and one existing medium test on the development machine. Medium tests start Postgres in Docker. Until CI exists this is the only check there is. | ½ day, unverified |
| G2 | Fork migrator | Its own migrations folder and migrations table under `server/src/fedimmich/`, run right after Immich's at startup, inside the same database lock. One line in `runMigrations()` (`repositories/database.repository.ts`), which also covers restore from backup and the medium tests' setup. Tables are named `fedimmich_*`. Reasoning in the cache design, under Decisions, 8. | ½ day |
| G3 | Fork settings | The fork's settings go in server config, as the design says for the trusted-instance list. This task adds the first ones: the cache directory and its size cap. | ½ day |

Notes:

- **G1's size is a guess.** Nobody has run the tests in this checkout.
  If Immich's Postgres image or its test setup does not work on the
  development machine, this grows.
- **G3 leaves one choice to its cycle's plan.** Immich's server config
  has two parts: environment variables (`dtos/env.dto.ts`, where
  `IMMICH_MEDIA_LOCATION` lives) and the stored system config. The plan
  picks one for each setting. Either way it edits upstream files.
- **G2 leaves one thing to check by running it:** whether Immich's
  schema-drift warning at startup complains about constraints on
  `fedimmich_*` tables. It ignores the tables themselves.

### Epic 1 tasks

About 8 days. Tasks 1 to 5 are new files only. Tasks 6 to 10 change
Immich code (paths relative to `server/src/`). Order: 1 to 6 in
sequence, then 7 to 10 in any order. Tasks 3 to 5 follow the
[cache design](cache-design.md).

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | URI module | Parse and build `fedimmich://peer/asset-id/file.ext` and the avatar form `fedimmich://peer/user/user-id/changed-at.ext`. `isRemote(path)`. | ½ day |
| 2 | Fetch interface and fake peer | `fetch(uri, range?)` returning a stream and length. A directory-backed fake for tests. | ½ day |
| 3 | Cache index | The cache table, through the fork migrator. An index interface with a Postgres implementation and an in-memory one. Medium tests against a real database, including two connections racing for one URI. Needs G2. | 1½ days |
| 4 | Cache files | Downloads through a temp file and atomic rename. Hard-link pins. One download per URI per process, with first-to-finish-wins across processes. Eviction in download order after each download. Cleanup of old pins and temp files. Unit tests on the in-memory index. Needs G3. | 1½ days |
| 5 | Resolver | `withLocalFile(path, fn)` gives a local path for the length of the call; local paths pass through. A handle form for streams that outlive the call. `openStream(path)` skips the cache. `evict(path)`. | ½ day |
| 6 | Read path | Resolve in `sendFile` (`utils/file.ts`), holding the pin until the response closes. Delivers the demo. | 1 day |
| 7 | Write guards | `storage.repository.ts` rejects reads, create, overwrite, rename, copy-to and utimes on remote paths; `unlink` becomes a cache eviction. `StorageCore.moveFile` returns early for remote paths. | ½ day |
| 8 | Bulk reads | Album zip (`services/download.service.ts`) and copy-to-library stream past the cache. | ½ day |
| 9 | Processing repositories | `media`, `metadata` and `machine-learning` repositories reject remote paths with a clear error. | ½ day |
| 10 | Job predicates | One "not remote" predicate on the `streamFor*` queries in `repositories/asset-job.repository.ts` (all but `streamForDeletedJob`, which must still reach remote rows) and on the asset and file streams in `repositories/integrity.repository.ts`, forced or not. Cache directory outside the folders the untracked-files check scans. A test per query that a remote asset is not selected. | 1 day |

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
- **The cache directory must support hard links.** Checked at startup,
  with a clear error.

## Phase 2: Two instances, read-only

| # | Epic | Contents | Size |
|---|---|---|---|
| 0 | Test setup | Docker Compose with three instances (A, B, C) and seed users. Every later epic is tested against it. | 1–2 days |
| 4 | Peer sync stream | Own payload types. User directory and albums. Cursor held by the puller, poke plus slow poll, backfill. Guarded upserts, including the home instance's exception for its albums, checked against the `owner` row in `album_user`. Building shadow albums. Skipping and logging duplicate-checksum assets. Refusing shared links to shadow albums until epic 9. | 1–2 weeks |
| 5 | Serving bytes and grants | `/federation/assets/<id>/<file>`. Issuing and checking album-scoped grants, including the issuer-is-home check. The real fetch behind the resolver. Live-photo video halves. Edited and original files. `/federation/users/<id>/avatar`: open to peers, and to grant holders when the person is a member of the grant's album. | 4–6 days |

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

Notes for when these epics are broken down:

- **Epic 6's single routing point** puts one decision in the path of
  every album write. Review it as closely as the read path in epic 1.
- **Epic 8 caches video segments,** and neither remote URI form has a
  place for a segment. It needs a third form or a cache of its own.

## Phase 4: Running the fork

- Our own CI workflow: server tests on every push. GitHub Actions is
  currently disabled on the fork, because Immich's workflows need
  Immich's infrastructure. Deferred until there is something
  substantial to test, and built right after epic 1, when the cache's
  race tests against a real database exist. Until then tests run
  locally (task G1). About 1 day.
- A scripted rebase onto each new Immich release. The first one past
  `v3.4.2` picks up `getDownloadFile`; remote paths must take its
  `originalFileName` branch (see the design, under Resolver). The script
  must also disable any upstream workflow the rebase adds
  (`gh workflow disable`), since new workflows start active. About
  1 day.

## Cycles

The work is done in plan-then-implement cycles. Each cycle gets its own
plan, written when it starts.

**Only the current phase is cut into cycles.** When a phase starts, its
epics are broken into tasks and then into cycles. A cycle does not have
to line up with an epic.

How the cycles are cut:

- **New code under `server/src/fedimmich/` is batched.** Mistakes there
  are cheap and contained.
- **Edits to Immich files are kept small.** Each one is a future rebase
  conflict, and the diff review is the main check on it.
- **Every cycle ends at something that runs:** passing tests or a demo.
- **Three to four days at most.**

"Immich code" says how much of the cycle edits upstream files.

### Phase 1 cycles

| # | Scope | Immich code | Ends when | Size |
|---|---|---|---|---|
| 1 | G1, and epic 1 tasks 1–2: local test run, URI module, fetch interface and fake peer. | None | The new unit tests pass locally, and one existing medium test runs | 1½ days |
| 2 | G2, G3, and epic 1 task 3: fork migrator, fork settings, cache index. | One line for the migrator, and the new settings in server config | Medium tests pass, with two connections racing for one URI | 2½ days |
| 3 | Epic 1 tasks 4–5: cache files, resolver. | None | Resolver tests pass against the fake peer | 2 days |
| 4 | Epic 1 task 6: read path. | Small, central | The phase 1 demo | 1 day |
| 5 | Epic 1 tasks 7–10: write guards, bulk reads, processing rejects, job predicates. | Many small edits | A test per guard and per query | 2½ days |
| 6 | CI workflow (from Phase 4). | None | A push runs the tests | 1 day |
| 7 | Epic 2: federation tables. Creating direct and indirect shadow users, and promoting indirect to direct. `.invalid` emails. Avatar URIs. | None; the tables go through the fork migrator | Shadow users can be created and promoted in tests | 2 days |
| 8 | Epic 2: guards. No sessions or API keys, admin endpoints, notifications, `GET /users`, partners, person sharing, cluster groups. | Many small edits | A test per entry point | 2½ days |
| 9 | Epic 3: keypair and well-known URL. Signed requests. WebFinger. Trusted-instance list and the mutual check. Versioned API skeleton. | Little | Two keypairs exchange a signed, version-checked request in tests | 3–4 days |

Cycles 1 to 6 follow task breakdowns. **Cycles 7 to 9 are a first
guess:** epics 2 and 3 have no task breakdown yet, so expect their
scope and sizes to change when each is planned.

Cycle 4 is the one to review most closely. It puts one decision in the
path of every file read.

## Later

- Client stretch goals: marking remote content, filtering indirect
  shadow users in the mobile share picker.
- UI for the per-album invite and public-link settings, and for the
  owner's list of links.
- Partners, person sharing and cluster groups across instances.
- Per-user "hide me from other instances" setting.
