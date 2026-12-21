# fedimmich design

Status: design draft, 2026-11-28. No design-level questions are open.
Nothing here is implemented. The remote content cache is designed in
[cache-design.md](cache-design.md); the work is ordered in
[roadmap.md](roadmap.md).

Source references were verified against Immich `main` at commit
`7ec5250` (2026-11-27), paths relative to `server/src/`. The fork is
based on `v3.4.2`, the latest release, which is 338 commits older. The
claims about file serving, job queries, album permissions and the schema
were rechecked on `v3.4.2` and hold; the rest have not been rechecked.
Differences that matter are called out where they apply. Anything not
marked "verified" is an assumption.

## Goal

Let a user on one Immich instance share an album with a user on another
instance, the way Google Photos lets any two accounts share. Each person
keeps using their own instance and their own unmodified clients.

In scope:

- Connecting identities across instances.
- Shared albums, with roles, comments and likes.

Out of scope:

- Partner sharing. Partners are generally on the same instance.
- Search over remote assets. Immich search covers own and partner assets
  only (`services/search.service.ts`, `getUserIdsToSearch`), so albums-only
  federation needs none.
- Editing remote assets. Immich restricts asset update, delete and edit to
  the owner (`utils/access.ts`), so remote assets are read-only.

## Approach

A small fork of Immich. Rows for remote people, albums and assets are real
Immich rows, so the existing web and mobile clients work without changes.
The fork adds:

1. Tables of its own, separate from Immich's tables and migrated
   separately (see Repository layout).
2. A storage resolver for remote file URIs.
3. Server-to-server endpoints.
4. Interception of writes to remote albums.
5. A few UI affordances in the web app.

Schema changes to Immich's own tables and a mobile fork are both avoided;
those are the expensive parts of maintaining a fork.

## Terms

Used in the examples below:

- **Home instance** of an album: the instance where it was created. Example: A.
- **Origin instance** of an asset: the instance holding its files. It is the
  home instance of the asset's owner.
- **Peer**: another instance that this one lists as trusted, and that lists
  this one.
- **Shadow user**: a local user row standing in for a person on a peer.
- **Indirect shadow user**: a shadow user for a person on an instance this
  one is not peered with, known only through a shared album.
- **Shadow album**: a local album row mirroring an album whose home is a peer.

Example cast: Dan owns an album on A. Bob (instance B) contributed a photo.
Carol (instance C) is a member.

## Identity and connections

- A handle is a person's user ID at their instance's host, such as
  `3f2a9c1e-…@photos.example`. It identifies a person across instances
  and is never shown; nothing looks one up. An instance's address
  travels with the data: a shadow user's row and a remote asset's path
  both carry it.
- Each instance has a keypair, published at a well-known URL.
- **The instance generates its own key** and stores it in a
  `fedimmich_*` table. The first process to start inserts it; the others
  read the same row. It survives restarts and travels with a database
  backup. There is no admin-supplied key and no rotation command: to
  replace a key, delete the row and restart.
- **Another instance's key is trusted because of where it was fetched:**
  over HTTPS from that instance's well-known URL. It is cached in a
  `fedimmich_*` table, shared by every process. When a
  signature fails against the cached key, the key is fetched once more
  and the check retried, which is how a replaced key reaches other
  instances. Keys are fetched only for instances on the trusted-instance
  list and for the holder named in a valid grant, and refetches are
  limited per instance. Whoever controls an instance's domain can speak
  as that instance; nothing is pinned.
- **Mutual trust is not negotiated or stored.** Each instance checks
  only its own list: it calls only instances on it, and refuses requests
  from any other with one fixed error, before fetching a key. A call
  succeeds only when each side lists the other. An instance learns it
  was removed from a peer's list when its next call is refused.
- **Consent is at the admin level.** Each admin keeps a list of trusted
  instances in server config: instances whose claims about their own
  users this admin believes. Trust is mutual: two instances are peers
  when each lists the other. No per-person handshake, and no UI.
- Peers share their user directories (user ID, name, avatar). Each user on
  a peer gets a shadow user on the local instance automatically. Shadow
  users cannot log in and own no local storage.
- Shadow users appear in the normal album share picker. Sharing with a
  remote person is picking their shadow user.
- **`GET /users` lists local users only.** Its other callers on web (the
  partner and cluster-group pickers, the sharing settings page) want
  nothing else. The album share picker on web loads from a
  share-candidates endpoint for the album instead: local users and
  direct shadow users, under the same `publicUsers` rule as `GET /users`.
  Web shares only albums that already exist, so the endpoint always has
  an album ID. Mobile's picker is unmodified and reads its local user
  table.
  A shared album appears for them as it would on one instance; leaving it
  is declining.
- Sharing exposes each instance's user list to its peers. Acceptable at
  friends scale; a per-user "hide me from other instances" setting can
  come later.
- Shadow users go through Immich's ordinary permission checks. New checks
  are added only where federation changed the meaning of an action.
- **Albums are the only thing a shadow user can be given.** Three other
  endpoints take a user ID and check only that the user exists
  (verified): partner create (`services/partner.service.ts`), person
  sharing (`person_user`), and cluster-group requests
  (`services/cluster-group.service.ts`). All three refuse shadow users,
  and the web pickers for them never list one, since they load from
  `GET /users`. Federating any of them is a later feature.

### Shadow user accounts

A shadow user is listed in a federation table (user ID, instance,
remote ID, handle). The user ID is a local one, generated here; the
remote ID is the person's ID on their own instance. Immich's `user`
table is unchanged.

**Email** is a display field, since a shadow user never logs in or
receives mail. It is the person's name as a slug, at their instance's
host, under the reserved `.invalid` top-level domain (RFC 2606): Bob
Smith on `b.example` is `bob-smith@b.example.invalid`. The slug is the
name in lower case, with each run of characters other than ASCII letters
and digits turned into one hyphen, hyphens trimmed from both ends, and
cut to 64 characters. When that address is taken, or the
slug is empty, the email is the handle under `.invalid` instead, which
is always free. Never the person's real address, because the local
instance would otherwise:

- link an OAuth login with that email to the shadow user
  (`auth.service.ts`, "link by email"), letting whoever controls the
  address at the local identity provider log in as the shadow user;
- send its own notification emails to the person
  (`notification.service.ts`);
- reveal the address to every local user through the user sync stream;
- fail to create the shadow user if the person also has a local account
  with the same address, since `user.email` is unique.

A `.invalid` address cannot collide with a real account, cannot match an
OAuth profile, and cannot receive mail. Notifications to shadow users are
skipped outright.

**Handles** are `user-id@host` with no port (RFC 7565). The instance
name may carry a port (`b.example:2283`); the handle's host is the
instance's host. The receiving instance builds the handle from the
remote ID and the instance, so the peer sync stream does not send one.
The name is as the directory gives it, and the other `user` columns take
their defaults. A
changed name updates the name, email and avatar in one upsert. A user the
directory sends as soft-deleted has its `deletedAt` mirrored on the
shadow user. Immich's nightly user delete check skips shadow users: the
peer's `userDelete` line or the departed instance sweep deletes one.

**Login is blocked** at every entry point (verified):

| Entry point | Blocked by |
|---|---|
| Password login | Null password; `login()` rejects users without one |
| OAuth by ID | Shadow users have no OAuth ID |
| OAuth by email | The `.invalid` email |
| Sessions, API keys, passkeys, uploads | Require an existing login as that user |
| An admin setting a password (UI or `immich-admin` CLI) | The explicit check below |

The explicit check: no session or API key is created for a user in the
shadow-user table. Every request needs one of them, so this is the
narrowest point that catches every case. Admin endpoints also refuse to
edit shadow users. Shadow users come and go with the peer's directory
and the trusted-instance list, not through the admin pages. The admin
user list leaves them out.

**Avatars** are shown for shadow users from a peer's directory, and only
for them. `profileImagePath` holds a remote URI (see Remote assets), and
`GET /users/:id/profile-image` already serves that column through
`sendFile` (verified), so the resolver fetches and caches it like any
other file. The URI carries the avatar's change time, so a new avatar is
a new URI and a new cache entry. The directory sends the avatar's file
extension with its change time, since the URI needs both. A shadow user the directory never
supplied has an empty `profileImagePath` and gets Immich's default
avatar, as a local user without a profile photo does. See Avatars, under
Transitive access.

## Shadow albums

For each remote album a local user belongs to, the local instance holds:

- An album row.
- Membership rows for all members, with their roles. The real owner's
  shadow user holds the `owner` role. `album` has no owner column;
  ownership is an `album_user` row, one per album (verified,
  `schema/tables/album-user.table.ts`).
- Asset rows with remote URIs, each owned by its contributor's shadow user.
- A federation-table row recording the album's home instance, the peer
  that first sent the album, and the album's ID there. The album line arrives before its members,
  so the home cannot be read from the `owner` row.

### Indirect shadow users

A co-member or contributor on an instance this one does not list still
needs a user row, because asset owners and album members must be real
users. These **indirect shadow users** come from the album's home
instance and are used only to fill in owner and member fields for that
album. They never appear in the share picker and cannot receive shares
or invites (see Trust).

**Direct or indirect is not stored.** A shadow user is indirect when
their instance is not on this instance's trusted-instance list, and that
is read from the list each time it matters. Adding the instance to the
list makes the same row an ordinary shadow user, and removing it makes
the row indirect again, with nothing to update.

What a start does for an instance that is not on the list: it deletes
the albums homed there and the assets its users own that no album
holds, deletes its shadow users that are in no album and own no asset,
empties the avatar of the rest and evicts the cached file, and clears
its cursors. It runs before the pull loops, holding every trusted
instance's pull lock. Assets owned by a listed instance's users are
never touched.

Example: A is peered with B and with C; B and C are not peered. Dan (A)
owns album X, Bob (B) contributed a photo, Carol (C) is a member.

| Data | A (album home) | B (Bob's) | C (Carol's) |
|---|---|---|---|
| Local users | Dan | Bob | Carol |
| Shadow users from peer directories | Everyone on B and C | Everyone on A | Everyone on A |
| Indirect shadow users (from A, for album X) | none | Carol | Bob |
| Album X | The real album, owned by Dan | Read replica, owned by shadow Dan | Read replica, owned by shadow Dan |
| Members of X | Dan, shadow Bob, shadow Carol | Shadow Dan, Bob, indirect Carol | Shadow Dan, indirect Bob, Carol |
| Dan's photo | Local file | Row pointing at A | Row pointing at A |
| Bob's photo | Row pointing at B, owned by shadow Bob | Local file | Row pointing at B, owned by indirect Bob |

Without the restriction, Carol could pick indirect Bob when sharing her
own album Y on C, and C would have to send album Y to B, an instance C's
admin does not trust.

### Rules

- **Remote rows get local IDs.** A federation table holds each remote
  row's ID on its own instance beside the local ID, and peers only ever
  see the remote one. A peer cannot name a local row, so no ID can
  collide. Rows are found by:

  | Row | Found by |
  |---|---|
  | Shadow user | Instance and remote ID |
  | Shadow album | Home and remote ID |
  | Remote asset | Owner's instance and remote ID |

  Sync is idempotent, and one asset arriving through two albums is one
  row. Asset file rows and edit records hang off their asset and are
  replaced with it, so they need no remote ID.
- **A peer writes only its own rows.** Its own users and their assets,
  and, as an album's home instance, that album's rows and the indirect
  shadow users and asset rows it vouches for. A local user's row is
  never written. See Applying a pulled stream.
- **One album per instance.** Two local members of the same remote album
  share one album row. The album is removed when its last local member is.
- **Shadow albums are read replicas.** Every change is sent to the home
  instance first and applied locally only after it is accepted.
- **Duplicate checksums are skipped.** Immich allows one owner two assets
  with the same checksum only when they are in external libraries
  (verified, unique indexes on `asset`). Remote rows have no library, so
  the second of two such assets cannot be stored. It is skipped and
  logged; the album shows one copy.

## Remote assets

A remote asset's `originalPath`, and its thumbnail and preview paths, hold a
URI such as `fedimmich://peer/asset-id/original.jpg`. The file extension is
kept at the end. A shadow user's avatar uses a second form,
`fedimmich://peer/user/user-id/changed-at.jpg`. Both carry the ID on the
peer, not the local one.

**A derived file's name carries the time its file row last changed,**
such as `thumbnail-1796500000000.webp`, as an avatar's does. The origin
may regenerate a thumbnail or apply a new edit, and the cache is keyed
by URI, so a name that stayed the same would keep serving the old
bytes. A new version is a new URI and a new cache entry. The receiver
evicts the old one once the new path is stored; if that fails, the
size cap removes it in time. An original's bytes never change, so its
name is `original.<ext>`.

Immich rewrites a thumbnail in place without touching its file row
(verified, `syncFiles` in `services/media.service.ts`). The fork makes
it update the row on every regeneration, after the file is written, so
the change time is a true version.

### Resolver

One function turns a stored path into a local path. Local paths pass
through. Remote URIs are fetched into an on-disk cache. Client reads
resolve in `sendFile`, so services stay unaware of where a file lives,
and the same bytes come back regardless of origin. The storage
repository does not resolve: its read methods reject remote paths, so a
job that reaches one fails loudly.

The cache has a design of its own: [cache-design.md](cache-design.md).
What the rest of this design relies on:

- The cache has a size cap. When it is full, the oldest downloads are
  evicted first.
- Its index is a `fedimmich_*` table in Postgres, so every server
  process shares one cache.
- A file being read is not taken from its reader.
- The cache directory is configurable, and must be on a filesystem
  that supports hard links.

Verified:

- File access is concentrated in `repositories/storage.repository.ts`,
  `media.repository.ts`, `metadata.repository.ts`,
  `machine-learning.repository.ts`, and `utils/file.ts`.
- Services almost never parse asset paths: one path-helper call on an asset
  path across `services/`, `utils/` and `cores/`.
- `services/hls.service.ts`, `services/metadata.service.ts` and
  `utils/storage.ts` import `fs` directly and need review.

Clients treat remote rows like any others. The one place a path reaches
them is `originalPath` in the asset API response
(`dtos/asset-response.dto.ts`). Verified uses:

- Mobile (`mobile/lib`) does not read it.
- Web reads only the file extension (`web/src/lib/services/asset.service.ts`,
  `web/src/lib/utils/asset-utils.ts`), which remote URIs keep, and shows
  the path in the asset details. A remote asset would show its
  `fedimmich://` URI there; cosmetic.

One difference on upstream `main`, not yet in `v3.4.2`: `getDownloadFile`
(`utils/file.ts`) names a download after `originalPath` when the storage
template is on, so a remote asset would download as `original.jpg`. When
the fork is rebased past that change, remote paths take the
`originalFileName` branch.

Treating remote content differently in clients, such as marking an
asset's origin, is a stretch goal.

Requirements:

- Writes to a remote URI are rejected.
- A cached file in use is not taken from its reader.
- User-requested bulk reads (album zip download, copy to my library) stream
  past the cache.

### Processing

The origin instance processes its own assets and publishes the results.
Remote rows arrive complete, so the receiving instance has no processing to
do.

**Every job query excludes remote assets, forced or not.** One shared
"not remote" predicate goes on each `streamFor*` query in
`repositories/asset-job.repository.ts` and on the asset and file streams
in `repositories/integrity.repository.ts`. The one exception is
`streamForDeletedJob`, which removes deleted rows and must still reach
remote ones; their file deletes become cache evictions.

Relying on rows being complete does not work (verified). Without the
predicate, non-forced runs select remote assets:

- **Nightly thumbnails**, which run unattended: an asset with a
  web-unsupported extension and no full-size file row is selected when
  the local `image.fullsize.enabled` is on. Whether that row exists is
  the origin's setting.
- **Video conversion and sidecar**: selected when there is no
  encoded-video or sidecar file row. An origin that needed no transcode
  has none.
- **Smart search, face detection, OCR**: selected on a missing embedding
  or timestamp, which the peer stream does not carry.
- **Metadata extraction**: selected when there is no `asset_job_status`
  row. This one does damage. `readTags` swallows errors and returns no
  tags, `stat` is a read and would download the original, and the
  handler then writes EXIF from the empty tags over the synced values.
- **Integrity checks**, on a schedule: the missing-files job calls `stat`
  on every path and the checksum job reads every original.

Two backstops:

- The processing repositories reject remote paths, so a job that reaches
  one anyway fails loudly.
- The cache directory is outside the folders the untracked-files check
  scans, so cached files are not reported as untracked.

### Derived files

Rule: a remote member gets exactly what a member on the origin instance
would get, served by the instance that computed it. Derived files are
never recomputed elsewhere; receivers cache them like originals. The
origin's settings govern its own assets.

Verified against the code:

- **Files per asset.** Besides the original, an asset has file rows of
  type full size, preview, thumbnail, sidecar and encoded video
  (`AssetFileType` in `enum.ts`), each in an edited and an unedited
  version (`isEdited` on `asset_file`). The peer stream sends these rows
  with remote URIs.
- **Edited assets.** Album members may fetch the edited or the original
  version; shared links get only the edited one (`isEditedOnly` in
  `dtos/auth.dto.ts`). The origin serves whichever is requested. Edit
  records are album metadata and sync like any other row.
- **Live photos.** The video half is a hidden asset, not in the album.
  Access to it follows access to the still (`access.repository.ts`, the
  `livePhotoVideoId` checks). The peer stream sends the hidden row with
  its still, and the origin honors grants for it on the same basis.
- **Pre-transcoded video** is an encoded-video file row, served like any
  other file. `Range` headers pass through.
- **Real-time streaming** (`services/hls.service.ts`) runs ffmpeg per
  playback session when someone presses play, using the stored stream
  analysis in `video_stream`. A receiver does not transcode: it passes
  the session's playlist and segment requests to the origin under the
  same grant and caches segments. If the origin has real-time streaming
  off, remote members get the pre-transcoded file, as its own members
  would.

## Server-to-server protocol

Plain HTTP requests signed with the instance key. No broker, no
ActivityPub.

### Peer sync stream

One stream per pair of instances, modelled on Immich's sync stream, which
is a finite JSON-lines response (verified, `services/sync.service.ts`).

- **Transport**: the instance signature proves which peer is calling. It
  carries no permissions.
- **Authorization**: the source sends what that peer's shadow users may see
  under Immich's normal rules. Scope is the union across those users.
- **Cursor**: one per line type, held by the pulling side and sent with
  each request. A pull that stops partway resumes from them.
- **Long polling**: the pulling side keeps one sync request open to each
  peer. With nothing to send, the source holds the response. It answers
  as soon as its stream would have a line, or with a bare `complete`
  after about 25 seconds, and the pulling side asks again. A change is
  whatever the stream would send, so the source keeps no state per
  caller. The hold stays under the idle timeout of common reverse
  proxies (nginx: 60 seconds). An unreachable peer is retried with a
  backoff.
- **Waking a held response**: the database announces changes. The fork
  adds a statement trigger to each table the stream's cursors read
  (`user`, `asset`, `asset_exif`, `asset_file`, `asset_edit`, `album`,
  `album_user`, `album_asset`), and each
  trigger sends a Postgres notification. The source listens on one
  connection. A notification makes each held response run the stream's
  queries once, about half a second later, so a burst of writes is one
  run. An idle source runs no queries for waiting peers. Every write is
  announced, whichever process made it. If the listening connection
  drops, a change waits for the end of the hold at most. Immich's own
  events are not used: none is raised for an album rename, a removed
  member, a deleted album or a role change.
- **Recovery**: long polling only decides when a response starts. The
  response is still the finite stream with a cursor per line type, so
  an instance that was down, or a pull that broke, resumes from its
  cursors.
- **Backfill**: triggered when a shadow user joins an album, as Immich does
  for users (`getBackfill` in `repositories/sync.repository.ts`).

Immich's existing stream is not reused directly because (all verified):

- It rejects API keys and stores checkpoints per session.
- Its user stream sends every user on the instance, with email.
- It carries no file path, and no instance for a user.
- A live photo's video half is not in the album, so it is not sent.
- `checksumAlgorithm`, a required asset column, is not in the payload.

The peer stream carries: albums, membership, co-member users with their
instances, assets (including live-photo video halves), file rows,
edit records, video stream analysis, EXIF, album-to-asset links, and
deletes. A row that came from another instance is sent with its remote
ID and that instance, never its local ID. Each user or asset ID on a
line has a sibling field naming its instance, and a local row is named
by this instance and its own ID. An album ID needs none: only the
album's home sends it. An `album` line names its owner, a user of the
home, so no album is known here without one. An album's thumbnail is kept
when this instance has the asset, and is otherwise null, so Immich picks
one. A `member` line names who added the member, by `inviterId` and
`inviterInstance`. Both are null for the owner, for a member an album was
created with, for a member added before the home kept this, and once the
inviter's account is deleted. The home keeps it in
`fedimmich_album_inviter`, written before Immich adds the member, only
for a user who is not a member yet.

**A member's instance also sends its own users' assets that sit in the
caller's albums.** Example: Bob on B added a photo to Dan's album on A.
The stream B serves A carries that photo's `asset` line when B links it
to its copy of the album, and again on each later change, so a
thumbnail generated after the add, an edit or a trashing reaches the
home. The home passes it on to the album's other instances.

**A contributed asset that is deleted or locked is sent as
`assetDelete`.** The stream B serves A names an asset of B's own user
that was in one of A's albums and has since been permanently deleted,
or moved to the locked folder. B never sends this for an asset that was
in none of A's albums. A deletes its copy, and its own stream then
removes the links on the album's other instances. A keeps the asset's
origin row, marked deleted, so its stream can still name the asset to
those instances.

- **Unlocking sends nothing.** Immich takes a locked asset out of every
  album and does not put it back on unlock, so the asset is in no album
  on B. Its owner adds it again, which is an ordinary add.
- **Only the bulk route locks a photo in an album of another instance.**
  The bulk route, which the web and mobile apps use, takes a locked asset
  out of every album. The single-photo route does not, so B refuses it for
  a photo in an album of another instance.
- **Limit: locked and unlocked while A cannot pull from B.** B no
  longer names the asset, since it is not locked now. A keeps it in the
  album and B's copy of the album does not, until the owner adds or
  removes it again.
- **Limit: deleted after its owner left the album.** B no longer has
  the album, so it does not know which home to tell, and A keeps its
  copy.

### Applying a pulled stream

The pulling side has three parts, kept apart:

- **Consuming the stream.** Lines are applied in batches. A batch and
  the cursors it reaches are committed together. Any error, including a
  line that fails its schema, fails the pull: earlier batches stay, and
  the next pull resumes from the last cursor, as Immich's own sync does.
  Expected cases are not errors (see below). This part knows nothing
  about albums.
- **Handling a line.** Each line type maps to Immich rows. Lines name
  rows by their remote IDs, which the handler turns into local ones
  through the federation tables. An unchanged row is not rewritten.
- **Authority.** Whether the peer may make this write.

**Authority is about instances, never users.** No user acts on this
path. The actor is the peer pulled from, P, and the trusted-instance
list and the transport have already settled that P is a peer and that
the stream is P's. What is left is whether a row is P's to write. P can
make two claims:

| P's claim | Rows it covers |
|---|---|
| "This is my user" | Shadow users of P, and the assets they own |
| "This is my album": P is its home | The album, its members and its links, and the users and assets of other instances that appear in it |

Three limits keep a wrong claim inside P's own rows:

- A local user's row is never written. When the home sends a link to a
  local user's asset, which is how a member's own contribution comes
  back, the link is written and the asset row is left alone.
- An album's owner is a shadow user of its home, one per album.
- An asset's file paths all point at its owner's instance.

**No user permission is checked here.** Whether Bob may add a photo to
Dan's album was decided by the album's home when Bob asked (see
Writes). The pulling side believes the home about its album and does
not ask again.

Per line:

| Line | Written when |
|---|---|
| `user` of P | Always |
| `user` of another instance | Sent as a co-member. Not a user of this instance. A row whose instance is on the trusted-instance list is left as it is: that instance's own directory fills it |
| `userDelete` | The user is a shadow user of P |
| `album` | The album is new, or its home is P. Its owner is a shadow user of P that this instance has, and the album's owner already if this instance has the album |
| `albumDelete` | The album's home is P |
| `member`, `memberDelete` | The album's home is P |
| `asset` | The owner is a shadow user. A change comes from the owner's instance, or from the home of an album holding the asset or the still it is the video half of, or no album holds either |
| `link`, `linkDelete` | The album's home is P |
| `assetDelete` | The asset's owner is a shadow user of P. The asset is deleted, with a live photo's video half that no other asset uses |

A line that fails these checks, or names a user or asset this instance
does not hold, writes nothing and is logged; its cursor still moves.
Handlers check before writing rather than catch errors, so a duplicate
checksum is found by a lookup before Postgres would refuse it. Two
pulls from one peer must never overlap, so the lookup has no race. One
loop per peer does all its pulls. Each pull takes a Postgres advisory
lock for its peer, so a second process cannot pull from that peer at
the same time.

A `linkDelete` or `albumDelete` leaves the remote asset rows in place,
even for an asset left in no album.

### Writes

Clients only talk to their own instance, so the local server makes the
call on the user's behalf. It always goes straight to the album's home
instance, recorded in the shadow album's federation row. Writes are never
relayed through another member's instance.

- **Album writes** (add or remove assets, rename, comment, like, invite,
  leave) are calls to a small server-to-server API on the home instance,
  one operation each. The API is versioned separately from Immich's own
  API, and peers cannot reach any other Immich endpoint through it.
- Each call names the shadow user it acts as, as `userId` in the body:
  the user's ID on the calling instance. The home instance checks that
  the user belongs to the signing peer, then runs Immich's normal
  service code and permission check as that user.
- A write refused by the fork's own checks answers `write_refused`
  (403) with one fixed message. A refusal from Immich's service reaches
  the peer unchanged and carries no federation `code`; the member side
  shows a 4xx without a code to the user as a refusal, with its message.
  Any other failure means the home could not be reached (502).
- One request to remove assets names at most 1000. A larger selection
  takes several requests, and a failure part-way keeps what was already
  removed. The home skips an asset it does not hold.
- One request to add assets names at most 250, fewer than a removal: the
  home runs about 9 queries per asset line, and a live photo is two lines.
  The request carries the lines of the assets the home may not know, and
  they must be the acting user's own. The home checks the album permission
  before it stores any line, and answers one result per asset, in order.
- A member's instance sends a line only for the acting user's own assets,
  and the others by their origin. It adds to its copy only what the home
  accepted, and a photo the home refuses is reported with the home's
  reason.
- One request to add members names at most 100, each by their instance and
  their ID there, with a role. The home checks the acting user's permission
  first, then looks the members up, so a user who may not invite cannot
  learn which users it knows. A member it does not know refuses the whole
  request, and nobody is added. A member already in the album is skipped.
- A member's instance refuses an indirect shadow user before it calls the
  home, and sends more than 100 new members in several requests. A failure
  part-way keeps the members already added.
- Once the home accepts, the member side changes its copy of a member or
  a role directly, not through Immich's service: a pull may already have
  changed the copy, and a change to a row already gone is not an error. A
  new member is inserted only if the row is not there yet.
- The decision "this album's home is a peer, call it instead of writing
  locally" is made in one place, not per endpoint.
- **Limit: workflow plugins skip that place.** Immich's workflow feature
  builds its own album and asset services
  (`workflow-execution.service.ts`), so a plugin's album and asset writes
  run Immich's code alone: a change to a shadow album stays local, and
  the fork's refusals do not apply. The built-in plugin acts only on the
  workflow owner's own photos and cannot reach this. A plugin an admin
  installs could.
- **Writes to an asset itself** (edit, delete) are refused unless the
  asset is local. Immich already restricts them to the owner.
- If the home instance is offline the user sees an error.

Two album writes need more than a single call:

- `PUT /albums/assets` takes several album IDs, which may mix local and
  remote albums, so it is split.
- Adding a local asset to a remote album publishes that asset to the home
  instance first.

### Comments and likes

Not part of Immich's sync stream; clients read them from `/activities`. For
a shadow album, that read is proxied to the home instance.

All four `/activities` routes (list, statistics, create, delete) are
answered from the home for a shadow album. The member turns users and
assets in the answer back into local IDs, and sends the request's user and
asset as origins. No comment or like is stored on the member. Only a table
of comment ID and album is kept, filled on list and create.

- **The home decides who may act**, by Immich's rule: members comment and
  like while the album's activity switch is on; the author or the album's
  owner deletes.
- **Delete finds the album from the comment ID.** Immich's delete route
  carries only the comment ID, so the member looks the album up in that
  table. An ID it never listed gets Immich's own refusal.
- **A comment by an unknown user, or on an unknown asset, is left out of
  the list.** The rest keep the home's order.
- **Reads answer empty when the home is unreachable**: no activities, zero
  counts. Create and delete answer a gateway error.
- **A refusal from the home reaches the user** as a bad request, with the
  home's message.
- **A hidden comment can make the count higher than the list.** The
  statistics are the home's, and the list drops what the member cannot map.

### Invites

An invite is a member row on the album's home, and the invited person's
instance pulls it. No message is queued: an instance that was offline
gets the row on its next pull. A member on another instance invites
through a write to the home, as for any other change, and sees an error
when the home cannot be reached.

**The album's home instance decides who can join.** A new member must be
a local user of the home instance or a user on one of its peers.
Whoever sends the invite, it goes to the home instance, which checks
that and the album's invite setting. There is no automatic peering: to
bring in a friend from an instance the home does not trust, the home's
admin and the friend's admin must list each other first. Users cannot
be smuggled in through a member on another instance.

**Each person is notified by their own instance.** An instance skips
notifications to shadow users. When the peer sync stream adds a local
user to a shadow album, or adds assets to one, that instance raises
Immich's own `AlbumInvite` and `AlbumUpdate` events, which only
`album.service.ts` raises otherwise. The member gets the usual email and
in-app notice, under their own notification settings. When a member
invites a user of their own instance, that instance writes the row to its
copy as soon as the home accepts, and the pull brings the same row.
Whichever inserts it raises `AlbumInvite`, so the person is told once. The
write names the inviter as the sender, and so does the pull, from the
`member` line's inviter. The pull names the album's owner when the line
has no inviter or the inviter is not a member of the copy.

**A photo of a user of another instance is in an album only while that
user is a member of it.** The photo's file stays on its owner's instance,
which serves it only for an album it knows. The album's home enforces the
rule in two places. An add that puts such a photo in an album its owner is
not in is refused with `no_permission`, whether it comes from a local user
or a peer, and creating an album leaves such a photo out. Removing a member
of another instance, or that member leaving, also removes their photos from
the album, and the other members' instances get a link delete for each.
Photos of local users keep Immich's rules.

Contributors' instances are not peered with the new member's instance;
bytes reach it through grants (see Transitive access). By the time a new
member can add anything, their instance has synced the album and knows
the origin of every asset in it.

**Picking users for someone else's album.** When Bob (B) adds people to
Dan's album (home A), the candidates are the users B knows about that A
would accept: the intersection of B's local and shadow users with A's
local users and A's peers. B gets A's peer list from A for this, from
`GET /federation/trusted-instances`: the names only, to a peer only,
asked each time the picker opens. A does not publish its peers'
directories to B, since those admins never agreed to share them with B.

When A cannot be reached, B offers its own users and A's users only, and
the picker still opens. A accepts its own users, and B's users as long
as it lists B.

A answers its list, not the instances it holds users of. So B can offer
a user A has not pulled: one of an instance that does not list A, or one
created moments ago. A refuses the add.

So a member can invite only people that both their own instance and the
album's home trust, and trust does not chain. Members of one album on
different instances see different candidate lists. With A peered with B
and with C, but B and C not peered, Dan can invite Carol (C) and Bob
cannot.

- Web: the share picker loads candidates from the server
  (`AddUsersModal.svelte` takes the loader as a parameter): the album's
  share-candidates endpoint, which for a remote album returns this
  intersection.
- Mobile, unmodified: shows all users; the server refuses ineligible
  ones when the invite is submitted.

The same split applies to indirect shadow users. Web's picker comes from
the share-candidates endpoint, which never returns them. Mobile's picker
lists every row
of its local user table (`presentation/pages/user_selection.page.dart`),
filled by the user sync stream. That table also supplies names for album
members and asset owners, so indirect shadow users stay in the stream;
mobile users can pick them, and the server refuses the share. Filtering
in the mobile app is part of the client stretch goal.

The server-side refusal is the real boundary; the scoped list is
convenience.

### Public links

Immich lets an album's owner and its editors create a public link to it
(verified: `shared-link.service.ts` requires `AlbumShare`, which passes
for both). On a shadow album that would be a local `shared_link` row:
not an album write, so the home instance would never see it and could
not list or revoke it.

**Whether an album can have public links, and who may create them, is a
property of the album, held by its home instance.** The setting is one
of: nobody, owner only, owner and editors. It applies to every member,
on any instance. Default: owner and editors, which is what Immich does
today. The principle: a member on another instance gets the rules they
would get on the home instance, so local albums behave as before and
remote editors are treated like local ones.

- **Creating.** A link to a shadow album is created on the member's own
  instance, so the URL the unmodified client shows is correct. Before
  inserting the row, that instance registers the link with the home
  instance, naming the shadow user. The home checks the setting and the
  user's role, and records the link: who made it, on which instance, and
  its options (expiry, download, upload). A refusal is shown to the user
  as an error.
- **Serving.** Visitors use the member's instance. Bytes come through
  the cache and that instance's existing album grant. No new grant type.
- **Uploads through a link** become ordinary album writes by the link's
  creator and go through the normal routing.
- **Listing and revoking.** The home instance holds the full list, so
  the owner can see every link to the album. Revoking one, or tightening
  the setting, tells the hosting instance to delete the row. The link's
  creator can also delete it, which is reported to the home.
- **Limit.** The hosting instance is trusted to delete on request, as it
  is already trusted to enforce per-user access for its members. If it
  does not, the remedy is the same as for any misbehaving peer: remove
  its members or delist it, and its grants stop within the hour.

Until this is built, shared links to shadow albums are refused, and so
are single-asset links to remote assets, which Immich's `AssetShare`
would otherwise allow for any album member.

## Transitive access

C and A are peers; C and B are not. The album contains Bob's photo.

- **Metadata** always comes from the album's home instance. C never syncs
  with B.
- **Bytes** come from the origin instance, using a grant signed by A.
  B and C never become peers.

This is a standard pattern: delegated authorization with sender-bound
tokens, like OAuth access tokens with DPoP (RFC 9449). A plays the
authorization server, B the resource server, C the client.

### Call sequence

Before it starts, A is peered with both B and C, Bob has contributed, and
Carol is a member. C holds Bob's asset row from A's peer sync
stream; its path is `fedimmich://b.example/<asset-id>/original.jpg`.

1. **Client to C.** Carol's client calls Immich's normal endpoint, such as
   `GET /api/assets/<id>/thumbnail`. C runs the ordinary access check.
2. **Resolver on C.** Remote path, cache miss. If C holds an unexpired
   grant for the album it skips to step 4.
3. **C to A.** C asks for a grant for album X to use at B, signed with
   C's key. The request names no user. A checks that album X has a
   member who is a user of C, and returns a grant signed by A: issuer A,
   audience B, holder C, album X, valid for one hour.
4. **C to B.** `GET /federation/assets/<id>/<file>`, for the original or
   any derived file (see Derived files), carrying the grant and signed
   with C's key. `Range` headers pass through. Real-time streaming
   sessions use the same grant. B checks that:
   - the grant is signed by A, using A's key, which B has as a peer;
   - A is album X's home instance in B's own records, so no peer can
     issue grants for an album it does not host;
   - the audience is B and the grant has not expired;
   - the request is signed by the holder, using C's public key from C's
     well-known URL, cached;
   - the asset is owned by a user on B;
   - the asset is in album X in B's own replica, which B has because Bob
     is a member, or is the video half of a live photo that is.
5. **B to C.** B streams the bytes. C caches them and serves the client.

Grants cover a whole album: permissions do not vary per asset, and B's
membership check keeps the grant inside the album. One grant call per
album and origin per hour covers every fetch.

**The grant request names no user.** A could not verify one: it sees
only C's signature, and C would name whichever member passes. Which of
C's users may see the album is C's to enforce, in step 1, before the
resolver is reached. The grant and C's cache are per instance either
way.

**Every fetch of an asset uses a grant,** including when the origin is
the album's home, which then issues a grant with itself as audience,
and when the origin and the reader are peers. The origin could instead
check the membership in its own replica, since only the home writes an
album's members. That was rejected:

- A new member's instance learns of the album from the home before the
  origin has pulled the member line, and would be refused until it had.
  A grant comes from the home's own records.
- A removed member would keep access for as long as the origin cannot
  reach the home. A grant expires within the hour.
- The reader would choose between two paths per fetch.

**A home that reads a contributed asset signs its own grant.** The
asset's origin is the member's instance, the album is the home's, and
the grant names the home as issuer and holder and the origin as
audience. No call is made. The home looks in its own albums first.

**An asset in several albums** is fetched under any one of them that
the reader holds. Every album that holds a remote asset is known to its
origin, since the asset's owner is a member of it.

### Who trusts whom

A is not lending its own permissions. It states a fact only it knows
authoritatively: instance C has a member of album X. B acts on that
because of its own rule: it serves Bob's assets in album X to whoever
album X's home instance says is a member. Bob agreed to that by
contributing. So B trusts A only for album X, and only because of Bob.

B needs no shadow user for Carol and no record of C. The grant names the
instance, not the user. B could not verify a user anyway; each instance
speaks for its own users, and C enforces per-user access in step 1.

C's signature on the request means a leaked grant is useless without C's
private key, so grants are not bearer tokens.

### Revocation and outages

- Revocation is expiry. A stops issuing grants for a removed member; B
  stops honoring them for a withdrawn asset as soon as A's sync reaches
  B. Cached copies cannot be recalled.
- If A is offline, held grants keep working until they expire, and
  cached bytes are always served.
- If B is offline, only cached bytes are served. No other instance can
  serve B's assets. This is accepted; having the home instance store or
  serve copies was considered and rejected (see Rejected alternatives).

### Avatars

A person's avatar is served by their own instance at
`GET /federation/users/<id>/avatar`, signed by the caller like every
other request. **Only peers may fetch it.** A peer already has the
person in its copy of the directory, so the avatar tells it nothing new.
Grants do not cover avatars.

An instance that is not a peer gets no avatar. Example: C shows Bob's
photos in album X under his name and instance, which A vouches for,
with Immich's default avatar.

Why not serve avatars under an album grant: anyone can be added to an
album without doing anything, and their face would then go to an
instance their own admin never listed. A contributed photo is different,
because contributing is the consent (see Policy). The home instance
sends a member's name and instance regardless; no one can be shown in
an album without them.

### Policy

- Contributing an asset to an album is consent for it to reach whoever the
  album's inviters add, on the home instance or its peers, and anyone
  holding a public link the album's setting allowed.
- Each album has a setting for who may invite people from other instances.
  Default: owner and editors, which is what Immich allows on one
  instance. The `AlbumShare` permission passes for editors as well as
  the owner (`utils/access.ts`). It guards four operations (verified):
  adding, removing and updating album users, and creating a shared link.
- Both settings follow one principle: a member on another instance gets
  the rules they would get on the home instance. The settings exist so
  an owner can tighten them, not to make remote members second-class.
- Each album has a setting for who may create public links (see Public
  links).

## Trust

- An instance is trusted to speak for all of its own users, by the
  instances that list it.
- Trust does not chain. An album's reach is bounded by its home
  instance's peers.

| Instance | Must list | Why |
|---|---|---|
| A (home) | B and C | Accepts both as speaking for their users |
| B (origin) | A | Believes A about album membership |
| C (reader) | A | Believes A about the album and its members |
| B and C | Nothing about each other | Grants carry what is needed |

- When C fetches from B, C claims only "I am C", proven by its key from
  its own domain. The authorizing claim comes from A. C checks the bytes
  against the checksum in A's sync stream.
- C learns B's address from the asset's path in A's sync stream.
  B learns C's from the grant.
- An album's home instance sees all of its metadata, and vouches for its
  members to every origin instance. C shows Bob under his name, as a
  user of `b.example`, because A says so; C never checks with B.
- **Indirect shadow users cannot receive new shares** (see Shadow
  albums). C refuses shares and invites to users whose instance it does
  not list, and leaves them out of the share picker. The refusal is in the
  album service the fork puts in Immich's place, for adding a member and
  for creating an album with members. A peer's request to add members runs
  the same service, so it is also how an album's home refuses a user of an
  instance it does not list.

## Rejected alternatives

- **Sidecar that rewrites Immich's API responses.** Fragile against the
  mobile app's local sync.
- **Guest login** (remote users log into the sharer's instance). Needs
  multi-server support in the clients.
- **Copying previews in as ordinary local assets.** Returns a different
  file depending on where an asset lives.
- **Mounting remote storage.** Jobs would read every original over the
  network.
- **ActivityPub.** Built for public posts pushed to followers; no good
  model for private media.
- **Per-person connections** (request/accept between two people). Needs
  connect and accept UI, which the unmodified mobile app lacks. Admin-level
  trust is enough at friends scale.
- **Chained trust** (an instance trusting its peers' peers). Hard to
  reason about; no admin could say who can reach their users.
- **Full mesh peering** between every pair of instances in an album. N²
  peerings, and every membership change must be broadcast. Grants give
  the same reach with no standing relationships.
- **Home instance stores all album bytes.** Avoids contact between
  contributors and members, but puts every contributor's originals on the
  home instance's disk and upload bandwidth.
- **Replaying the client's Immich request on the home instance.** Exposes
  every Immich endpoint to peers and ties peers to identical Immich API
  versions. Replaced by a small explicit server-to-server API.
- **Pokes** (the source tells a peer it has changes, and a slow poll
  covers lost ones; turned down 2026-12-05). Needs a second route, a
  record on the source of what each peer was last told, and a rule for
  what counts as a change: Immich raises no event for an album rename
  or a removed member. A poke that arrives during a pull must also
  queue one more. Long polling needs none of these. Its cost is one
  idle request per peer about every 25 seconds.
- **Checking again on a timer while a response is held** (turned down
  2026-12-05). The source would run the stream's queries for each
  waiting peer every few seconds, all day, on an idle instance.
  Postgres notifications cost nothing while nothing changes.
- **Waking a held response on Immich's events.** Immich raises none for
  an album rename, a removed member, a deleted album or a role change,
  so a timer would still be needed behind them.

## Version skew

Accepted risk: peers may run different Immich releases. This is fine as
long as Immich's model for albums and users does not change drastically
between versions. Two safeguards:

- The server-to-server API carries a version. Peers refuse a mismatched
  major version with a clear error rather than misbehaving.
- The peer stream uses its own payload types, not raw Immich rows, so an
  Immich schema change means updating one mapping.

At friends scale, peers are expected to upgrade at around the same time.

## Open questions

None at the design level.

### Deferred to implementation

These affect effort, not design.

- How much of `sync.repository.ts` is tied to a single user ID, and so
  how much of it the peer sync stream can reuse. The worst case is
  separate queries for the peer stream.
- Whether any job outside `asset-job.repository.ts` and
  `integrity.repository.ts` selects assets on its own. Moves and deletes
  are already safe centrally: the storage repository refuses moves of
  remote paths and turns their deletes into cache evictions.

## Repository layout

This repository is a fork of Immich. `main` is based on an upstream release
tag (currently `v3.4.2`) with fedimmich commits on top, and is rebased onto
each new release. The `upstream` remote is `immich-app/immich`. Files that
belong only to fedimmich avoid upstream paths:

- Docs live under `fedimmich/`.
- Server code lives under `server/src/fedimmich/`, with specs beside
  it. The server's tsconfig, lint, test runner and Dockerfile cover
  only `server/`, so code outside it would need a build of its own.
- Database tables are named `fedimmich_*` and have their own migrator:
  a migrations folder and migrations table separate from Immich's, run
  right after Immich's at startup. Immich's migration order file would
  otherwise conflict on every rebase, and in production its migrator
  refuses a migration dated before one already applied. See
  [cache-design.md](cache-design.md), under Decisions, 8.
