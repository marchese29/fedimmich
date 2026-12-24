# fedimmich roadmap

Status: plan, 2026-11-28. Implements [design.md](design.md) and
[cache-design.md](cache-design.md). Sizes are rough estimates in days of
focused work.

Total: roughly 9 to 12 weeks. The peer sync stream (epic 4) is the
largest unknown.

## Phase 1: Foundations

Testable on a single instance. Done; its cycles are under Cycles.

| # | Epic | Contents | Size |
|---|---|---|---|
| G | Fork groundwork | The server's tests running locally. A migrator for the fork's own tables. The fork's first settings in server config. Every later epic builds on these. | 1–2 days |
| 1 | Storage resolver | Resolve `fedimmich://` paths through a fetch interface. A size-capped on-disk cache with its index in Postgres. Refuse writes and moves of remote paths; turn their deletes into cache evictions. Stream bulk reads past the cache. Exclude remote assets from every job and integrity query. Tested against a fake peer. | 7–8 days |
| 2 | Shadow users | The trusted-instance list as a fork setting. Federation tables. Shadow users, direct or indirect by whether their instance is on the list. `.invalid` emails. No sessions or API keys for shadow users. Admin endpoint guards. Skip notifications. Keep shadow users out of `GET /users`; a share-candidates endpoint for the web album share picker. Refuse shadow users as partners, in person sharing and in cluster-group requests. Avatar URIs in `profileImagePath`. | 5–6 days |
| 3 | Trust and transport | Instance keypair at a well-known URL. Signed requests (HTTP Message Signatures). Refusing instances that are not on the trusted-instance list. Versioned server-to-server API skeleton. | 4–5 days |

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

### Epic 2 tasks

About 5½ days. Tasks 1 to 3 are new files only. Tasks 4 to 9 change
Immich code (paths relative to `server/src/`). Order: 1 to 3 in
sequence, then 4 to 9 in any order.

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | Trusted-instance list and shadow-user table | The trusted-instance list as a fork setting (`fedimmich/config.ts`), moved here from epic 3. `fedimmich_shadow_user` through the fork migrator: user ID, instance, handle. A repository with `isShadow(userId)` and `isIndirect(userId, trusted)`. | 1 day |
| 2 | Creating shadow users | Create a shadow user from (instance, user ID, handle, name, and an avatar's change time and extension if there is one), in one transaction: a cluster group, the `user` row and the federation row. The user ID is the person's ID on their own instance. Email is the handle under `.invalid`; no password, no OAuth ID. Calling it again updates name and avatar. Medium tests, including a user turning from indirect to direct when their instance is added to the list. | 1 day |
| 3 | Avatars | `profileImagePath` holds the avatar URI, or is empty when no change time was given. A medium test that `GET /users/:id/profile-image` serves a shadow user's avatar from the fake peer, and that a new change time is a new cache entry. | ½ day |
| 4 | No sessions or API keys | Refuse to create a session or an API key for a shadow user. Sessions are created in two places (`services/session.service.ts`, `createLoginResponse` in `services/base.service.ts`) and API keys in one (`services/api-key.service.ts`). | ½ day |
| 5 | Admin guards | `services/user-admin.service.ts` refuses update, delete, restore and preference changes for shadow users; reads still work. `grantAdminAccess` in `services/cli.service.ts` refuses them too. | ½ day |
| 6 | Notifications | `services/notification.service.ts` skips shadow users: the album invite and album update emails, and the in-app cluster-group request notice. | ½ day |
| 7 | Share candidates | A share-candidates endpoint for an album, in a fork controller: local users and direct shadow users, under the same `publicUsers` rule. The web album share picker (`web/src/lib/services/album.service.ts`) loads from it. The user sync stream is unchanged. | ½ day |
| 8 | Sharing refusals | Partner create (`services/partner.service.ts`) and cluster-group requests (`services/cluster-group.service.ts`) refuse shadow users. Person sharing gets a test only. | ½ day |
| 9 | Queries that list all users | A "not a shadow user" predicate on three queries in `repositories/user.repository.ts`: `getList`, `getUserStats` (server statistics) and `getCount` (telemetry). A test per query. | ½ day |

Notes:

- **Shadow users are not created through `createUser`** (`services/
  base.service.ts`). It requires an admin to exist, hashes a password
  and emits `UserCreate`, which counts the user in telemetry.
- **`user.clusterGroupId` is required,** so each shadow user gets a
  cluster group of its own, as a local user does.
- **Person sharing is already refused.** It only accepts users in the
  sharer's cluster group, and joining a group needs a login as the
  joining user. The test pins that down.
- **Only the album share picker wants shadow users.** Every other web
  caller of `GET /users` wants local users, so that list drops shadow
  users and the album picker gets its own endpoint. Epic 7 extends the
  same endpoint for remote albums.
- **Task 7 leaves one choice to its cycle's plan:** regenerate Immich's
  checked-in OpenAPI spec and SDKs for the new endpoint, or call it from
  web with a hand-written request.
- **Nothing calls task 2 outside tests** until the peer sync stream
  (epic 4).
- **Direct or indirect is not stored.** A shadow user is indirect when
  their instance is not on the trusted-instance list, read each time it
  matters. Nothing has to be updated when the list changes, and there
  is no promote step. Only the list moves here from epic 3; the mutual
  check stays there.
- **The predicate goes only on queries that list all users.** Lookups
  by ID and joins must still find shadow users: they are album members,
  asset owners and comment authors. Every such query is in
  `repositories/user.repository.ts`, and all were checked. The ones not
  in task 9 need nothing: the user delete job only sees soft-deleted
  users, and unlinking all OAuth IDs finds none to unlink.
- **`getList` never returns shadow users,** so it takes no option. That
  hides them from `GET /users`, memory generation, the admin user list
  and the CLI's `list-users`. Storage template migration also calls it,
  only to read storage labels, and shadow users have none. Task 5's
  guards are still needed: the admin endpoints take a user ID.
- **The admin CLI was checked command by command.** `grant-admin` is
  the only one that needs a guard (task 5). `media-location` may print
  a remote URI among its example paths, and its rewrite is anchored to
  the folder the admin types, so remote URIs are not changed.

### Epic 3 tasks

About 4½ days. Tasks 1 to 6 are new files, apart from one line for
task 3. Task 7 changes Immich code (paths relative to `server/src/`).
Order: 1 to 7 in sequence. Decisions are in the design, under Identity
and connections.

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | Instance name | Two fork settings (`fedimmich/config.ts`): the instance's own name, as `host` or `host:port`, and a switch that allows plain HTTP between instances, for tests. With no name set, the instance signs nothing and refuses every federation request. | ½ day |
| 2 | Instance key | `fedimmich_instance_key` through the fork migrator. An Ed25519 keypair, inserted if absent and then read back. A medium test with two connections racing to create it. | ½ day |
| 3 | Key document | `GET /.well-known/fedimmich`, public: the instance's name, its public key and the API version it speaks. One line in `excludePaths` (`constants.ts`). | ½ day |
| 4 | Signing and verifying | Functions with no I/O. Sign a request and verify one against a given key (RFC 9421): method, target URI, creation time, and a digest of the body when there is one (RFC 9530). Refuse signatures outside a time window. Unit tests, including the RFC's Ed25519 test vector. | 1 day |
| 5 | Peer keys | Fetch an instance's key document and cache it in memory. Refuse a document that names a different instance. One refetch when a signature fails, limited per instance. Tested against a local HTTP server. | ½ day |
| 6 | Peer client | One function for outbound calls. It refuses instances that are not on the trusted-instance list, signs the request, and turns the two fixed refusals (not listed, wrong version) into typed errors. | ½ day |
| 7 | Guard and API skeleton | A guard for federation routes: caller on the list, or the fixed error before any key fetch; then the signature; then the caller's name is handed to the handler. `GET` and `POST /api/federation/v1/hello` as the first routes. Any other version under `/api/federation/` gets the fixed version error. Keeping the raw body for the digest: one line in `app.common.ts`. A test where two instances with different keys call each other. | 1 day |

Notes:

- **The verifier builds the target URI from its own name,** not from
  the `Host` header. A reverse proxy may rewrite `Host`, and a request
  signed for another instance must fail.
- **Replay protection is the time window only.** No store of seen
  signatures. A replayed request inside the window repeats a call the
  peer was allowed to make.
- **Task 4 takes the key as an argument.** Epic 5 verifies requests from
  instances that are not on the list but hold a grant, with the same
  function behind a different guard.
- **Federation routes are marked public for Immich's auth guard,** which
  rejects any route that does not declare itself. The fork's guard does
  the real check. They are left out of the OpenAPI spec.
- **Design paths gain a prefix.** The design writes
  `/federation/assets/...`; the routes are under `/api/federation/v1/`.
- **The key is created on first use,** not at startup. The background
  worker makes outbound calls too, and whichever process needs the key
  first creates it.
- **Task 4 leaves one choice to its cycle's plan:** a library for HTTP
  Message Signatures, or a hand-written version that supports only the
  fields above. `jose`, already a dependency, covers the key formats but
  not the signatures.
- **Task 7's raw-body line applies to every JSON request.** The plan
  checks its memory cost, or limits it to federation paths.

## Phase 2: Two instances, read-only

Done; its cycles are under Cycles.

| # | Epic | Contents | Size |
|---|---|---|---|
| 0 | Test setup | Docker Compose with three instances (A, B, C) and seed users. Every later epic is tested against it. Its first spec has A call B through the admin hello trigger. | 1–2 days |
| 4 | Peer sync stream | Own payload types. User directory and albums. A cursor per line type, held by the puller. Long polling, backfill. Applying pulled lines under the design's authority rule. Building shadow albums. Raising Immich's album invite and album update events for local members of a shadow album. Skipping and logging duplicate-checksum assets. Refusing shared links to shadow albums until epic 9. | About 3 weeks |
| 5 | Serving bytes and grants | A version in each derived file's name. `/federation/assets/<id>/<file>`. Issuing and checking album-scoped grants, including the issuer-is-home check. The real fetch behind the resolver. Live-photo video halves. Edited and original files. `/federation/users/<id>/avatar`: open to peers only. | About 7½ days |

Milestone 1: two admins list each other. Dan on A shares an album with
Bob on B, and Bob browses it in the unmodified mobile app.

Notes for when these epics are broken down:

- **Epic 4 task 13 handles an instance that leaves the trusted list.**
  Its shadow users that stay, because they are in a shared album, still
  hold an avatar URI. The origin refuses new fetches, but a cached copy
  would keep being served. Empty their `profileImagePath` and evict the
  cached file. Also:
  - Its cursors must be cleared. Otherwise, if it is listed again within
    30 days, the `user` cursor has already passed those users and their
    avatars stay blank.
  - Every start sweeps every instance that is not on the list, with no
    marker and no new table. This also covers an instance unlisted right
    after a `reset`. Each step does nothing when there is nothing to do,
    so a crash partway is repaired by the next start.
  - Albums homed at an unlisted instance are deleted, with the assets
    its users own that no album holds.
  - The sweep must not run during a pull: an indirect user whose member
    line is in a later batch would be deleted as unused. So it runs at
    startup, before any pull loop starts, and it holds every trusted
    instance's pull lock so a second microservices process cannot pull
    meanwhile.

### Epic 4 tasks

About 18½ days. All new files, apart from task 11, which changes Immich
code (paths relative to `server/src/`), and task 9, whose migration
adds triggers to eight of Immich's tables. Order: 1 first.
Then 2 and 3 (the instance that sends) and 4 to 7 (the instance that
pulls), in either order. Then 8 to 13.

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | Payload types | One type per line of the stream: user, album, member, asset, album-to-asset link, their deletes, and ack, reset and complete lines. Every line carries an ack that moves one cursor. An asset line carries its file rows, EXIF and edit records. The mapping from Immich rows. A local path becomes `fedimmich://<this instance>/<asset-id>/<file>`; a remote path is sent as it is. Unit tests. | 1 day |
| 2 | Queries on the sending side | The caller's scope: albums with a local owner and a member who is a shadow user of the calling instance. Queries for the user directory, albums, members, co-member users, assets with live-photo video halves, links, and deletes from Immich's audit tables. Changes since a cursor, and everything in one album up to a cursor; assets also by new link. The albums the caller's users joined, in join order. Medium tests, including that an album with no member from the caller is never sent. | 2 days |
| 3 | Sync route | `POST /api/federation/v1/sync`: takes a cursor per line type, answers in JSON lines. An album the caller's users joined since its cursor is sent whole, and a pull that stopped inside one resumes there. A cursor older than the audit tables reach back gets a reset line. Tested with an instance calling itself. | 1½ days |
| 4 | Applying a stream | A table holding one cursor per instance and line type, through the fork migrator, and its repository. Schemas that validate each inbound line. Applying one batch: its lines in order, then its cursors, in one transaction. A line that fails is skipped and logged, and its cursor still moves. A handler per line type behind one interface, with none written yet. Medium tests against a recording handler. | 1½ days |
| 5 | Applying users | The new email rule in `ShadowUserRepository.upsert`, with the handle built there. Shadow users get a local ID, and the federation row holds their remote ID, unique per instance. The sending side sends a shadow user's remote ID. `user` and `userDelete` lines: directory entries become shadow users of the calling instance, and of no other. Co-member entries from an album's home instance may create indirect shadow users. A user removed from the directory is deleted. Medium tests. | 1½ days |
| 6 | Applying albums and assets | `fedimmich_remote_album` (album ID, home instance, remote ID) and a remote-asset table (asset ID, owner's instance, remote ID), with their repositories. `album`, `member`, `asset` and `link` lines, in that order: albums, members, assets with their file rows, EXIF and edit records, and links. Each handler turns remote IDs into local ones. The sending side sends the remote IDs of shadow albums and remote assets. No deletes. Medium tests per row of the design's authority table. | 3½ days |
| 7 | Applying removals | `albumDelete`, `memberDelete` and `linkDelete` lines, found by remote ID. Remote asset rows are kept; a sweep for unlinked ones is left for a later design. The album is deleted by `albumDelete`, which the home sends when the last of this instance's users leaves, and when its owner's user is deleted. Medium tests. | 1½ days |
| 8 | Pull loop | A streaming call in the peer client. A loop per instance on the trusted-instance list, in the microservices worker: read the cursors, apply the stream batch by batch through task 4, and ask again. One loop per instance, each pull under a Postgres advisory lock. A backoff while the instance is unreachable. | 1½ days |
| 9 | Long polling | The sync route holds a response that would carry no line, and answers with a bare `complete` after about 25 seconds. A fork migration adds a statement trigger that sends a Postgres notification to `user`, `asset`, `asset_exif`, `asset_file`, `asset_edit`, `album`, `album_user` and `album_asset`. A listener in the API worker wakes held responses, which run the stream's queries again. | 1½ days |
| 10 | Notifications | Raise `AlbumInvite` when the stream adds a local user to a shadow album, and `AlbumUpdate` for its local members when it adds assets. Not for the assets that arrive with a new album. | ½ day |
| 11 | Shared-link refusal | `create` in `services/shared-link.service.ts` refuses an album that has a `fedimmich_remote_album` row. | ½ day |
| 12 | Three-instance spec | Dan shares an album with Bob and Carol. B and C list the album, its members and its assets. B holds Carol as an indirect shadow user. A rename, an added asset and a removed member arrive. | 1 day |
| 13 | Departed instances | At startup, for every instance not on the trusted list (note above): delete its albums and the assets no album holds, delete its shadow users that are in no album and own no asset, empty the avatar of the rest and evict the cached files, and clear its cursors. Holds every trusted instance's pull lock meanwhile. Medium tests. | 2 days |

Notes:

- **Nothing in `sync.repository.ts` is reused.** Every query there
  filters on one user ID. The peer stream filters on the set of one
  instance's shadow users, so it has its own queries of the same shape:
  `updateId` ranges for changes and the audit tables for deletes. This
  answers the design's first deferred question.
- **Rows written on the pulling side get that instance's own
  `updateId`,** set by Immich's `updated_at` trigger. Local clients then
  receive shadow rows through Immich's sync stream with no change to it.
- **File rows are sent with their asset, as a full set.** `asset_file`
  has no audit table and is not in Immich's stream. The pulling side
  replaces the set. A file row deleted with no other change is noticed
  only when its asset next changes.
- **Stream analysis is left to epic 8.** The design names a
  `video_stream` table; in `v3.4.2` the analysis is in `asset_video`,
  `asset_audio` and `asset_keyframe`, with no `updateId`. Only real-time
  streaming reads it.
- **Task 1 fixes the file names in remote URIs,** one per file type and
  edited or not. Epic 5 serves the same names.
- **The stream sends no handle.** A user line carries the user's ID on
  its instance, the instance and the name. The pulling side builds the
  handle, `user-id@host`, and the email. See the design, under Shadow user
  accounts.
- **Task 5 changes how a shadow user's email is built.** Epic 2 made it
  the handle under `.invalid`, with the handle passed in. It becomes
  the name as a slug at the instance's host, and the handle form only
  when that address is taken. The handle is no longer an input. The
  slug is cut to 64 characters, the limit for an address's local part.
- **The stream has a cursor per line type, as Immich's has.** The
  puller saves them as it applies lines, so a pull that stops partway
  resumes where it stopped, and no failure depends on an album's size.
  The sending side keeps no state per caller. Audit rows are kept 30
  days, which sets the reset rule.
- **A cursor must be saved with the lines it covers.** Task 4 commits
  each batch and its cursors together; apart, a crash skips or repeats
  lines.
- **Task 4 applies lines in groups.** A line without an ack belongs to
  the next line that has one. A batch ends on an ack.
- **Only a line's own failure may be skipped.** Task 4 skips a line
  that fails validation, the authority rule, or a Postgres data or
  constraint check. Any other error fails the batch, and would fail it
  again on every pull. So the line schemas bound what Postgres would
  refuse some other way: text that reaches a btree index
  (`originalFileName`, EXIF `city`), the checksum's length, and the
  number and depth of edit records.
- **Tasks 5 to 7 add no rule of their own.** What a peer may write is
  the design's table, under Applying a pulled stream. A case the table
  does not cover goes back to the design, not into a handler.
- **A peer's `userDelete` lines include users of other instances,**
  because they come from its audit table. Task 5 skips those quietly.
- **Task 6 handles a still whose video half is missing.** A still may
  name a `livePhotoVideoId` this instance does not hold, or one with a
  different owner. It is stored without it.
- **Task 7 must delete the album itself, and its assets.** Immich's
  trigger deletes an album when its `owner` row goes
  (`album_user_delete`), and leaves its shadow assets behind. Removing
  the last local member leaves the album behind. In both cases task 7
  deletes the album and the shadow assets no other album holds, with
  their video halves. Deleting the owner's user is the same case.
- **An asset owned by a local user can come back from an album's home
  instance,** once epic 6 lets members contribute. Task 6 keeps the
  link and leaves the row alone.
- **The pull loop is the fork's own code,** not an Immich job, so it
  edits no upstream file. Reasoning in the design, under Peer sync
  stream and Rejected alternatives.
- **Task 8 needs its own timeout.** The peer client's 10 s limit covers
  a whole response body, which a large album would exceed. The stream
  has no limit on its length, only on silence, and that limit is longer
  than task 9's hold.
- **Task 9 is built before task 8.** A loop against a route that does
  not hold would ask again every second.
- **Task 8 has no trigger for a single pull.** The loop always has a
  request open, and two pulls from one instance must not overlap. Tests
  wait for the expected state.
- **Task 9 adds no rule for what counts as a change.** A response is
  held while the stream would carry no line, so every change the stream
  sends ends the hold, including an album rename and a removed member,
  for which Immich raises no event.
- **Task 9's trigger function goes in its own Postgres schema.**
  Immich's startup drift check reports an extra function in `public`.
  It ignores extra triggers.
- **Task 9 waits about half a second after a notification** before it
  runs the queries. The stream's upper bound is one millisecond in the
  past, so a run at once could miss the row that caused it.
- **Known gaps at the end of the epic:**
  - A shadow asset whose link never arrives stays until its origin
    deletes it. Nobody can see it.
  - Trash days differ. Immich's trash job hard-deletes a trashed shadow
    asset on this instance's delay; if the origin restores it later,
    the row comes back without its link.
  - A user who leaves a shadow album here is not reported to its home
    until epic 6.
- **The epic ends without bytes.** Albums, members and asset rows
  arrive; thumbnails fail until epic 5 puts the real fetch behind the
  resolver.

### Epic 5 tasks

About 7½ days. All new files, apart from task 1, which changes epic
4's payload mapping and asset handler, and one condition in Immich
code (`services/media.service.ts`, relative to `server/src/`). Order:
1 to 10 in sequence. Decisions are in the design, under Remote assets and
Transitive access.

| # | Task | Contents | Size |
|---|---|---|---|
| 1 | Versioned file names | On the sending side, a derived file's name carries the time its file row last changed, in milliseconds: `thumbnail-<time>.webp`, `preview-edited-<time>.jpeg`. An original stays `original.<ext>`. `syncFiles` in `services/media.service.ts` upserts every generated file's row, changed or not. On the pulling side, a file row whose path changed or that is gone has its old URI evicted from the cache, after the batch commits. Medium tests. | 1 day |
| 2 | Grant format | Functions with no I/O. Sign a grant with the instance key and verify one against a given key: issuer, audience, holder, album, expiry. Unit tests, including an expired grant and each wrong field. | ½ day |
| 3 | Grant route | `POST /api/federation/v1/grants`, behind the existing guard. The request names an album and an audience, and no user. The album has a local owner and a member who is a shadow user of the caller, or the fixed refusal. The grant is valid for one hour. Medium tests. | ½ day |
| 4 | Grant guard | A second guard, for routes that take a grant. In order: the issuer is on the trusted-instance list or is this instance; the grant verifies against the issuer's key; the audience is this instance and it has not expired; the request is signed by the holder, whose key is fetched from its well-known URL. The holder need not be on the list. The handler gets the holder, the issuer and the album. Tests with a holder that is not listed. | 1 day |
| 5 | Asset route | `GET /api/federation/v1/assets/<id>/<file>`, behind the grant guard. The issuer is the album's home in this instance's records. The asset is owned by a local user, and is in the album or is the video half of a live photo that is. The file name is mapped back to the original or a file row. `Range` passes through. Medium tests per check. | 1 day |
| 6 | Byte calls in the peer client | A call that returns a byte stream, with a range. Its limit is on a stalled transfer, not on total time. A call to an instance that is not on the trusted-instance list is allowed when it carries a grant. | ½ day |
| 7 | Holding grants | Ask an album's home for a grant, and keep it per home, album and origin until shortly before it expires. One request in flight per key. | ½ day |
| 8 | Fetcher | The real `RemoteFetcher`, used when the instance has a name. An asset URI is found through the remote-asset table, then an album that holds the asset or the still it is the video half of, then a grant, then the fetch. A missing file and a bad range become the errors the interface names. A whole original is checked against the asset's checksum as it downloads. Tests with an instance that calls itself. Cycle 31 added the album the instance is home to, so the home can fetch a guest's photo under a grant it signs itself. | 1 day |
| 9 | Avatars | `GET /api/federation/v1/users/<id>/avatar`, behind the existing guard, for local users only. The fetcher's avatar form is a signed call to the URI's instance, with no grant, refused when that instance is not on the list. | ½ day |
| 10 | Three-instance spec | B and C load a thumbnail and the original of Dan's asset through Immich's own endpoints, the original with a `Range`. A shows Bob's avatar. | 1 day |

Notes:

- **Task 1 changes the names epic 4 task 1 fixed.**
- **The version is `asset_file.updatedAt`, and task 1 makes Immich
  move it on every regeneration.** Today `syncFiles` upserts a
  thumbnail, preview or full-size row only when its path or flags
  changed, so a file rewritten in place, as after a second edit, leaves
  the row alone (verified). Task 1 drops that condition. An encoded
  video's row is already upserted every time. In both places the file
  is written before the row.
- **The `syncFiles` edit changes nothing a client sees.** Its two
  callers are generation jobs. Nothing in Immich reads the row's
  `updatedAt` or `updateId`, and `asset_file` is not in Immich's sync
  stream (verified). Its unit tests in `media.service.spec.ts` assert
  that an unchanged file is not upserted, and change with it.
- **Regenerating every thumbnail resends every shared asset's line.**
  Peers fetch the new files when they are next viewed. The bytes did
  change, and the cursors make the resend resumable.
- **The thumbhash was rejected as the version.** It needs no Immich
  edit, but a regeneration that leaves it the same is missed, and
  encoded videos would need a second source.
- **Rows already pulled under the old names are left alone.** No
  instance has fetched a byte through them, and the origin serves the
  current file whatever version is asked for.
- **Task 1's eviction is best effort.** A reader that still holds the
  old path may download it again. That copy is correct for its URI, and
  the size cap removes it.
- **Task 5 serves the current file whatever version is asked for.**
  Refusing a stale version would fail reads until the reader's pull
  catches up. Serving it caches new bytes under the old URI until task
  1 evicts it.
- **Every fetch uses a grant,** including from the album's home, which
  issues one with itself as audience. So the two-instance flow runs
  tasks 2 to 8 end to end.
- **A holder that is not on the list has no real flow until epic 6.**
  Until members contribute, every asset's origin is its album's home,
  and the reader is the home's peer. Task 4's tests use an instance
  with a second key; the three-party spec is epic 6's.
- **Task 4 verifies the grant before it fetches the holder's key.** No
  key is fetched for a caller without a valid grant.
- **A grant is a signed token through `jose`,** already a dependency,
  which checks issuer, audience and expiry. The request's signature
  does not cover the header that carries it: the grant names its
  holder, and the signed target URI fixes the asset.
- **Task 6's limit must not grow with the file.** The peer client's
  10 s limit covers a whole body, and the stream's 40 s limit is sized
  to outlast the sync route's hold. A byte call gets its own, shorter
  limit on silence.
- **Task 7 holds grants in memory.** Each process asks for its own and
  a restart asks again: one small call per process, album and hour. A
  table would add a migration and cleanup to save it.
- **Task 8 checks originals only.** A derived file has no checksum in
  the stream. Bulk reads stream past the cache and are not checked: the
  bytes have reached the client before the last one is hashed.
- **An asset no held album contains cannot be fetched.** There is no
  album to ask a grant for. This is epic 4's unlinked-asset gap;
  nobody can see such an asset.
- **The fake peer stays** for tests that set its directory.

## Phase 3: Collaboration

Epics 6 and 7 are done. Epic 8 is deferred; see Later. Epic 9 waits
until the fork is deployed, and is not yet cut into cycles. Phase 4's
deployment cycles come next.

| # | Epic | Contents | Size |
|---|---|---|---|
| 6 | Writes | Server-to-server operations. Single routing point. Splitting multi-album requests. Publishing a local asset to the home instance before adding it. Comments and likes read from the home instance. | 1 week |
| 7 | Invites | Refusing shares to indirect shadow users. The write that adds a member, on both sides. The inviter, stored on the home and carried in the stream. The remote-album case of the share-candidates endpoint. Three-instance end-to-end tests. | 4–4½ days |
| 8 | Video streaming | Proxying real-time streaming sessions to the origin; caching segments. | 2–3 days |
| 9 | Public links | Per-album setting on the home instance: nobody, owner only, or owner and editors. The per-album setting for who may invite people from other instances, moved here from epic 7. Registering a link with the home before creating it locally. The home's list of links. Revoking, and deleting links when the setting tightens. Uploads through a link routed as album writes. | 4–5 days |

Milestone 2: Bob contributes photos and comments, and invites another
person from B. Dan invites Carol on C, and she sees Bob's photos and
name, with the default avatar and no trust between B and C. Bob cannot
invite Carol.

Notes for when these epics are broken down:

- **Epic 6's single routing point** puts one decision in the path of
  every album write. Review it as closely as the read path in epic 1.
- **Epic 8 caches video segments,** and neither remote URI form has a
  place for a segment. It needs a third form or a cache of its own.
- **Epic 9's uploads through a link skip the routing point.**
  `addToSharedLink` in `services/base.service.ts` adds the upload to
  the album directly. Nothing reaches it for a shadow album while
  links to shadow albums are refused.
- **Epic 6 is the first real flow for a three-party fetch.** Once a
  member contributes, an asset's origin is no longer its album's home.
  A reader then calls an origin it does not list, and the home fetches
  a contribution under a grant it issues to itself, with no call.
  Epic 5 built the reader's call; cycle 31 built the home's own grant.
  Epic 6 adds the three-instance spec for them.

### Epic 6 tasks

About 12 days, against the week first estimated. Every write has two
sides, and each task is one of them:

- **Home side:** the instance that holds the real album. It receives
  the write and decides.
- **Member side:** the instance of the person making the change. It
  sends the write.

Example: Bob on B adds a photo to Dan's album on A. B is the member
side and A is the home side.

Order: 1 first. Then each home-side task before its member-side task.

| # | Side | Task | Contents | Size |
|---|---|---|---|---|
| 1 | Home | Write API, and album details | What every write route shares: the request names a user, who must be a shadow user of the calling instance; the album is one this instance is home to; users and assets are named by instance and ID and turned into local IDs. Then Immich's own service runs as that user, with its own permission check. First route: change an album's name, description, order, cover and activity switch. Medium tests. | 1½ days |
| 2 | Home | Removing assets, and members | Routes to remove assets from an album, to leave it, to remove another member and to change a member's role. Medium tests. | 1 day |
| 3 | Home | Adding assets | The route to add assets. The request carries an asset line, as in the sync stream, for each of the caller's own assets the home may not hold. They are stored through the existing asset handler, then Immich's own add runs. A result per asset. Medium tests, including a live photo and a duplicate checksum. | 1½ days |
| 4 | Home | Comments and likes | Routes to list an album's activity, count it, add a comment or like, and delete one. Answers name users and assets by instance and ID. Medium tests. | 1 day |
| 5 | Member | Routing point, with tasks 1 and 2's writes | One place decides that an album's home is another instance and sends the write there. A client method per route. When the home accepts, the same change is made to the local copy; when it refuses or cannot be reached, the user gets an error and nothing changes. Medium tests against an instance that calls itself. | 2 days |
| 6 | Member | Adding assets | Build the asset lines for the user's own assets, call the home, and add locally only what the home accepted. `PUT /albums/assets` is split: each remote album goes to its home, the local ones to Immich. Medium tests. | 1½ days |
| 7 | Member | Contributed assets in the sync stream | The stream an instance serves gains its own users' assets that sit in the caller's albums, so a later thumbnail, edit or trashing reaches the home. Medium tests. | 1 day |
| 8 | Home | A contributor's deleted asset | The home removes an asset its owner's instance has deleted. Decision made: `assetDelete`; the origin row outlives the asset. Medium tests. | 1 day |
| 9 | Member | Comments and likes | The four `/activities` routes are answered from the home for a shadow album, with users and assets turned back into local IDs. No comment is stored; only which album each listed ID belongs to. Medium tests. | 1½ days |

Notes:

- **Task 7 is not optional.** A phone adds a photo to an album right
  after uploading it, before its thumbnail exists. The home gets an
  asset with no files, and only task 7 sends them later.
- **The home already accepts task 7's lines.** The asset handler takes
  a change from the owner's instance (verified,
  `peer-asset-handlers.ts`). So task 7 has no home-side half.
- **Task 8 was a gap in the design.** The stream had no line for a
  deleted asset. `assetDelete` settled it, in cycle 31.
- **Task 5 applies a write locally by letting Immich's own service
  run** after the home accepts. The pull that follows finds the rows
  already there and changes nothing. This is the design's rule, under
  Shadow albums: sent to the home first, applied locally only after it
  is accepted.
- **Task 5 fixes a known fault.** B accepts a local asset into a shadow
  album today, and the album then differs from A's (cycle 26 log).
- **Removing a member and changing a role are in task 2,** though the
  design's list of writes does not name them. Immich lets an editor do
  both, and a member on another instance gets the home's rules.
  Inviting is epic 7.
- **Activity is never copied.** Comments and likes live only on the
  home. Task 9 cannot use Immich's permission check to delete one,
  since the row is not there; the home decides.
- **Writes to an asset itself need no work.** Immich limits editing and
  deleting to the owner, and a remote asset's owner is a shadow user,
  who cannot sign in.

### Epic 7 tasks

About 4 to 4½ days. Sides as in epic 6. Order: 1 to 3 in sequence, then
6 and 7, then 4 and 5.

| # | Side | Task | Contents | Size |
|---|---|---|---|---|
| 1 | Both | Refusing indirect shadow users | Adding a member, and creating an album with members, refuse a shadow user whose instance is not on the trusted-instance list. Medium tests. | ½ day |
| 2 | Home | Adding members | The route to add members, each named by instance and ID, with a role. Immich's own add runs as the acting user, with its own permission check and task 1's refusal. Medium tests. | 1 day |
| 3 | Member | Adding members | Adding a member to a shadow album goes to the home first, then to the copy. A local user who was added gets Immich's invite notice once. Three-instance spec. | 1–1½ days |
| 4 | Home | Trusted-instance list | A route that answers a peer with this instance's trusted-instance list. Medium tests. | ½ day |
| 5 | Member | Share candidates for a shadow album | The endpoint returns local users and the shadow users of the instances the home lists, and of the home itself. Medium tests. | ½ day |
| 6 | Home | The inviter in the stream | The home stores who added each member, for an add by a local user and for one a peer sent. The `member` line carries the inviter's instance and ID. Empty for a member added before this. Medium tests. | ¼ day |
| 7 | Member | Naming the inviter | The pull names the line's inviter as the sender of the invite notice, and the album's owner when the line has none or the inviter is not known here. The spec asserts the name. | ¼ day |

Notes:

- **There is no outbox.** An invite is a member row on the home, and
  the invited person's instance pulls it. See the design, under Invites.
- **Task 3 fixes a known fault.** B adds a member to its copy of a
  shadow album today, and the home never hears of it.
- **Bob cannot invite Carol because B refuses,** not A. A lists C and
  would accept her. On B she is indirect, and task 1 refuses before any
  call is made.
- **Task 1 is also the home's eligibility check.** A new member is a
  local user of the home or a user of an instance it lists, which is to
  say not indirect there.
- **Immich's permission check already covers the acting user.** The home
  runs `addUsers` as the peer's shadow user, and `AlbumShare` passes
  for the owner and editors only (`utils/access.ts`).
- **Task 3 leaves one choice to its cycle's plan:** who raises
  `AlbumInvite` for a local user. The pull raises it only for a member
  row it adds, and the member side may have written the row first.
- **Tasks 6 and 7 make the notice the same whichever path raises it.**
  After task 3 the member side's write names the inviter and the pull
  names the album's owner, so the name depends on which inserted the
  row first. They also fix the name for an invite that never raced: an
  editor on A who invites Bob is named, not the owner.
- **Task 6 leaves one choice to its cycle's plan:** where the inviter is
  stored. The fork has not added a column to a table of Immich's so far.
- **Task 3's spec needs a second user on B.** The seeds have one user
  per instance.
- **Task 5 has no three-instance spec.** B lists only A, so the
  candidates there are the same with or without the home's list.
- **The invite setting moved to epic 9,** which builds the same kind of
  per-album setting for public links.

## Phase 4: Running the fork

- Our own CI workflow: server tests on every push. GitHub Actions is
  currently disabled on the fork, because Immich's workflows need
  Immich's infrastructure. Deferred until there is something
  substantial to test, and built right after epic 1, when the cache's
  race tests against a real database exist. Until then tests run
  locally (task G1). About 1 day.
- A rebase onto each new Immich release, done by hand. It is not
  scripted: the `v4.0.1` rebase was mostly upstream API changes that
  need judgment. What broke then, as a list to check next time:
  - **Code that compiles but no longer does anything.** Fork
    controllers were not validated until they were passed to
    `registerSchemas`, and the share dialog ignored a prop Immich had
    renamed (`loadUsers` to `usersQuery`). Tests did not catch the
    second.
  - **Test harnesses.** Immich's controller test setup dropped the hook
    that keeps a federation request's raw body, and every service mock
    needed the new `ResourceRepository`.
  - **Removed API behaviour the fork leaned on,** such as `me` as an
    album user ID.
  - **Fork branches inside Immich functions,** such as `isRemote` in
    `getDownloadFile`. A rewritten function loses them without a
    conflict.
  - **The image build.** `server/Dockerfile` gained a native addon
    stage. On the Pi, build its stages one at a time.
  - **New upstream workflows,** which start active. Disable each
    (`gh workflow disable`).
  - **Then run** type checks, lint on the fork's files, the fork's unit
    and medium specs, the SQL and OpenAPI sync, and the three-instance
    e2e.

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
- **One mechanism per cycle.** New code is cheap to fix but not cheap
  to review. A rule about what another instance may write is settled in
  the design before the cycle that builds it.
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
| 7 | Epic 2 tasks 1–3, fork-only code: trusted-instance list, shadow-user table, creating shadow users, avatars. | None | Shadow users are created in medium tests, turn direct when their instance is listed, and an avatar is served from the fake peer | 2½ days |
| 8 | Epic 2 tasks 6, 7 and 9, changes to what Immich does: notifications, share candidates, queries that list all users. | A few small edits, and one line in web | A test per change, and the web album share picker lists a shadow user | 1½ days |
| 9 | Epic 2 tasks 4, 5 and 8, guards: no sessions or API keys, admin guards, sharing refusals. | Many small edits | A test per entry point | 1½ days |
| 10 | Epic 3 tasks 1–4: instance name, instance key, key document, signing and verifying. | One line | The key document is served, and the RFC's test vector verifies | 2½ days |
| 11 | Epic 3 tasks 5–7: peer keys, peer client, guard and API skeleton, and an admin hello trigger. | Two small edits | An instance that lists itself calls its own hello route over a real socket, in tests. Two instances with different keys are left to epic 0 | 2½ days |

Cycle 4 is the one to review most closely. It puts one decision in the
path of every file read.

### Phase 2 cycles

| # | Scope | Immich code | Ends when | Size |
|---|---|---|---|---|
| 12 | Epic 0: Compose stack with instances A, B and C, seed users, and the first spec. | None; new files under `e2e/` | A calls B through the admin hello trigger, in a spec | 1 day |
| 13 | Epic 4 tasks 1–2, what the sending side reads: payload types, queries. | None | Medium tests pass on every query | 3 days |
| 14 | Epic 4 task 3: sync route. | None | An instance that lists itself reads its own stream, in tests | 1½ days |
| 15 | Epic 4 task 4: applying a stream, with no line type handled. | None | Medium tests feed a stream to a recording handler: cursors move with each batch, and a bad line is skipped | 1½ days |
| 16 | Epic 4 task 5: applying users. | None | A peer's directory becomes shadow users with local IDs, in medium tests | 1½ days |
| 17 | Epic 4 task 6: applying albums and members, then assets and links. No deletes. | None | Medium tests apply a stream, and Immich's album API returns the shadow album and its assets | 3½ days |
| 17a | Cleanup: `ShadowUserRepository` and `RemoteAlbumRepository` write `user`, `cluster_group`, `album` and `album_user` rows with hand-written SQL. Write through Immich's own repositories, constructed over the caller's transaction, keeping the per-field comparisons. The `album` line names its owner, since Immich's `AlbumRepository.create` needs one. | Two small additive methods: `UserRepository.updateWithDeleted`, `AlbumUserRepository.upsert` | The existing medium tests pass, with no `updateId` moved by an unchanged line | 1 day |
| 18 | Epic 4 task 7: applying removals. | None | A removed link, member and album are gone; the remote asset rows stay | 1 day |
| 19a | Epic 4 task 9: the sync route holds its response. The trigger migration, the listener for the database's notifications, and the hold. | None; a fork migration adds triggers to eight Immich tables | Medium tests: a held response answers when a row changes, and with a bare `complete` when none does | 1½ days |
| 19b | Epic 4 tasks 8 and 12: the streaming call in the peer client, the pull loop, and the three-instance spec. | None | Dan shares an album on A, and B and C list it, in a spec | 2½ days |
| 20 | Epic 4 tasks 10 and 11: notifications, shared-link refusal. | One small edit | A test per change | 1 day |
| 21 | Epic 4 task 13: departed instances. | None | Medium tests show a departed instance's albums and unlinked assets deleted, its unused shadow users deleted, the rest without avatars, and its cursors cleared | 2 days |

The design's authority rule, under Applying a pulled stream, is the
thing to review most closely. It decides which rows another instance
may write. Cycles 16 to 18 build it line by line and add nothing to it.

| # | Scope | Immich code | Ends when | Size |
|---|---|---|---|---|
| 22 | Epic 5 task 1: versioned file names, and evicting the old version. | One condition dropped in `syncFiles`, and its unit tests | Medium tests: a regenerated file is sent under a new name, and the old URI leaves the cache | 1 day |
| 23 | Epic 5 tasks 2–3: grant format, grant route. | None | An instance that lists itself is issued a grant that verifies, and an album with no member from the caller is refused, in tests; and B is issued a grant by A in a spec | 1½ days |
| 24 | Epic 5 tasks 4–5: grant guard, asset route. | None | A test per check, including a holder that is not on the list; and C presents A's grant to B in a spec | 2 days |
| 25 | Epic 5 tasks 6–8: byte calls, holding grants, the fetcher. | None | An instance that lists itself serves its own asset through the resolver and the cache, in tests | 2 days |
| 26 | Epic 5 tasks 9–10: avatars, three-instance spec. | None | B and C load Dan's thumbnail and original, and A shows Bob's avatar, in a spec | 1½ days |
| 27 | Cleanup: every `PeerClient` caller builds a path and picks a method. Give the client one method per federation route (hello, grant hello, grant, sync, asset file, avatar), each validating its answer, as `GrantHolder` does for a grant. `call`, `stream` and `bytes` become private, and the specs reach them through the route methods. | None | The existing tests pass, with no path or method outside the client | 1–2 days |

Cycle 24 is the one to review most closely. Its guard and route decide
who is handed a file's bytes.

### Phase 3 cycles

Epics 6 and 7. A cycle is one feature and holds both sides of it (see
Epic 6 tasks). **Each pull request is one side,** home or member, never
both. The home-side request comes first and ends in medium tests; the
member-side request ends the cycle in a spec on the three instances.

| # | Scope | Pull requests | Immich code | Ends when | Size |
|---|---|---|---|---|---|
| 28 | Album details: the write API and the routing point, with one write through them. | a, home: task 1. b, member: task 5, for task 1's route. | None expected; the cycle's plan confirms where the routing point sits | Bob on B renames Dan's album, and A and C show the new name, in a spec | 3 days |
| 29 | Removing assets, and members. | a, home: task 2. b, member: the rest of task 5. | None | Bob leaves and is gone from A and C, in a spec | 1½ days |
| 29.5 | Cleanup, fork-wide, starting with a design discussion. **Records, not IDs:** fork code passes IDs between layers and reads the same row again at each, for example `PeerWriteService` reading a shadow user and then its user, and each sync handler's `find` followed by an `upsert` that selects the row again. Load a record once and pass it on. Immich's own services still take IDs. **Runs of lines:** `link` and `linkDelete` lines are applied a run at a time, with set queries in `RemoteAssetRepository`, so a backfill no longer costs about 4 queries per asset. **Asset origins:** `RemoteAssetRepository.originsOf` takes an ID with no remote row to be this instance's own asset. Join from `asset` instead, so a local asset is known by its original path and an ID that names no asset is dropped before the write is sent. **Names:** fields name what they hold (`albumService`, `shadowUserRepository`), and "held" (`findHeld`, `findHeldAsset`, `findHeldUser`) is replaced by names that say what is returned, such as `localIdsOf`. **A flaky test:** "answers with a bare complete after holdMs when nothing changes" in `peer-sync-hold.spec.ts` stops failing at 299 ms of 300. | One or two, each one side, as the design settles. | None | The existing tests pass, and a medium test applies a 1000-link backfill in a fixed number of queries | Discussion, then 2–3 days |
| 30 | Adding assets. | a, home: task 3. b, member: task 6. | None | Bob adds a photo on B, and A and C list it, in a spec | 3 days |
| 31 | Contributed assets stay current. | a, member: task 7. b, home: task 8. c, member: sending, the lock refusal and the spec. d, home: fetch from a local album. e, home: the origin row outlives the asset. f, home: a remote photo stays only in albums its owner is in. | None | A and C show the thumbnail of a photo Bob added before it was generated, C loads the original from B, and the photo leaves A and C when Bob deletes it, in a spec | 4½ days |
| 32 | Comments and likes. | a, home: task 4. b, member: task 9. | None | Bob comments on B, and Dan and Carol read it; Bob deletes it, in a spec | 2½ days |
| 33 | Epic 7: inviting to another instance's album. | a, home: tasks 1 and 2. b, member: task 3. | None | Bob on B invites a second user of B, and A and C show them; Bob inviting Carol is refused, in a spec. Milestone 2 | 2½–3 days |
| 33.5 | Epic 7: the invite notice names the inviter. | a, home: task 6. b, member: task 7. | None | Beth's notice names Bob, and Bob's names the editor on A who invited him, in cycle 33's spec | ½ day |
| 34 | Epic 7: share candidates for a shadow album. | a, home: task 4. b, member: task 5. | None | Medium tests, with an instance that calls itself | 1 day |
| 35 | Live refresh for pulled changes. Immich v4 tells open clients which resources changed; the pull does not. | a, member: the pull sends Immich's resource events. | None | A pull that changes an album, its members or its photos sends one event per album to the album's local members, in medium tests | ½ day |

Request 28b is the one to review most closely. Its routing point is in
the path of every album write.

Cycle 35 notes:

- **No protocol change.** The events come from the lines the pull
  already applies. The home side needs nothing: a peer's write goes
  through Immich's album and activity services, which send the events.
- **Handlers ask, the runner sends.** A handler runs inside its batch's
  transaction, so it returns an effect and `PeerEffectRunner` sends the
  event once the batch has committed. An event sent earlier makes the
  client read the old rows.
- **Which lines:** `album`, `member`, `memberDelete`, `link`,
  `linkDelete` and `albumDelete`. The album is changed, except for
  `albumDelete`, where it is deleted. The album list is changed too when
  an album or a local member is added or removed.
- **One event per album per response,** however many lines name the
  album.
- **Recipients are read after the commit,** from the album's members.
  `albumDelete` and `memberDelete` read them in the handler first and
  carry them in the effect, since the rows are gone by then.
- **An applied line asks for the event even when it changed no row.**
  A local user's write to a shadow album updates the copy first, so the
  line that follows finds nothing to change. Asking anyway is what
  refreshes that user's other tabs and the album's other local members,
  with no second place that sends events. The cost is a refetch for a
  line that repeats what the copy holds.
- **Left out:** comments and likes made on another instance. They are
  read from the home on request and no line carries them, so they need
  a protocol change. `asset` and `assetDelete` lines are left out too;
  a changed or deleted photo shows on reload.

Cycle 31 is the first three-party fetch: C reads bytes from B, an
instance it does not list, under A's grant.

### Phase 4 cycles

Deployment. Dan's instance runs stock Immich `v4.0.1` today, the
version the fork is built on. Friends run their own instances, some on
a Raspberry Pi.

| # | Scope | Immich code | Ends when | Size |
|---|---|---|---|---|
| 36 | CI and releases. A job that builds the server image and runs the three-instance specs against it, on every pull request. On a `v<immich>-fed.<n>` tag: build for amd64 and arm64, run the specs, push the image to GHCR under that tag, and create the GitHub release. A unit test that pins the enum values the peer stream's schemas accept. | None | A pull request runs the three-instance specs, and a tag publishes an image that both architectures can pull | 1 day |
| 37 | Deployment guide and rollback. A setup guide for Docker Compose: the fork's image, the `FEDIMMICH_*` settings, the paths another instance must reach over HTTPS, and the rule about updates. A tested way back to stock Immich before federation is on. Two checks: a video larger than the cache's size cap, and that `machine-learning/` is unchanged, so Immich's image serves. | None | Stock Immich `v4.0.1` starts on a database the fork has migrated, after the fork's tables and triggers are dropped | 1 day |

After cycle 37 the rollout is Dan's, in this order:

1. Keep the instance on `v4.0.1` and take a backup.
2. Switch to the fork's image with no instance name set. Run it as
   plain Immich for a few days.
3. Choose the instance name and open the federation paths to other
   instances.
4. Set the name and the first trusted instance.
5. Bring on the first friend with the guide, and check Milestone 1 by
   hand.

Phase 4 notes:

- **An instance must not update past the fork's Immich version.** The
  fork cannot run on a newer database. After the switch, updates come
  only through a release of the fork. This holds for friends' instances
  too, and for anything that updates images by itself.
- **The switch adds nothing to Immich's schema.** The fork's migrations
  create `fedimmich_*` tables and triggers on eight Immich tables.
  Until an instance name and a trusted instance are set, nothing is
  pulled.
- **Rollback has two stages.** Before the first pull, stock Immich
  starts on the database as it is. After it, the database holds shadow
  users and remote assets that stock Immich would treat as broken files,
  and the cleanup script in [deployment.md](deployment.md) removes them
  first. Every one of them is named in a `fedimmich_*` table, so local
  users' data is kept. The first pull comes with trust, not with the
  first share: it brings the peer's user directory.
- **A video larger than the cache's cap plays but is never kept.** It is
  evicted as soon as it is ready, so each later request, a range
  included, fetches the whole file again. Requests at the same moment
  share one fetch.
- **The instance name is permanent.** Other instances store it in every
  shadow user row and remote asset path.
- **Release tags are Immich's version and a counter:** `v4.0.1-fed.1`,
  then `v4.1.0-fed.1` after a rebase. The server still reports Immich's
  version, which the mobile app compares with its own.
- **The peer API stays at version 1 by adding only.** New optional
  fields, new line types and new endpoints. A changed line is a new
  line type beside the old one, as Immich's sync does with `AlbumsV2`
  and `AlbumsV3`.
- **A receiver skips a line type or enum value it does not know, and
  its cursor moves on.** So a sender must not send one to an older
  instance. Before the first new line type, the sync request gains a
  list of the line types the puller reads, and the sender sends only
  those; a request without the list means today's types. About half a
  day, and it is not needed for the first release.
- **Several enums in the peer stream are Immich's own.** A rebase can
  add a value to the stream without a change to fork code. Cycle 36's
  test fails when that happens, and the value then needs a new line
  type.
- **Limits were sized for Dan's instance.** Check the pull's batch
  sizes and timeouts on a friend's Raspberry Pi once one is running.

## Later

- Epic 8, real-time video streaming across instances. Immich's
  real-time transcoding is in alpha and off by default. Without it a
  remote video is fetched whole into the cache on first play and served
  from there, so its origin sends it once per instance.
- Client stretch goals: marking remote content, filtering indirect
  shadow users in the mobile share picker.
- UI for the per-album invite and public-link settings, and for the
  owner's list of links.
- Partners, person sharing and cluster groups across instances.
- Per-user "hide me from other instances" setting.
- A readable handle chosen by the person, and WebFinger to find them by
  it, if a feature ever needs a typed handle. Nothing does today.
  WebFinger cannot serve an instance on a non-default port (RFC 7033).
