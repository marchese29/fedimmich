# fedimmich design

Status: design draft, 2026-11-27. No design-level questions are open.
Nothing here is implemented.

Source references are to Immich `main` at commit `7ec5250` (2026-11-27),
paths relative to `server/src/`. Anything not marked "verified" is an
assumption.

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

1. Federation tables of its own, separate from Immich's tables.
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

- Handles look like `dan@photos.example`. Lookup is by WebFinger.
- Each instance has a keypair, published at a well-known URL.
- **Consent is at the admin level.** Each admin keeps a list of trusted
  instances in server config: instances whose claims about their own
  users this admin believes. Trust is mutual: two instances are peers
  when each lists the other. No per-person handshake, and no UI.
- Peers share their user directories (name, handle, avatar). Each user on
  a peer gets a shadow user on the local instance automatically. Shadow
  users cannot log in and own no local storage.
- Shadow users appear in the normal share picker, on web and mobile
  unmodified. Sharing with a remote person is picking their shadow user.
  A shared album appears for them as it would on one instance; leaving it
  is declining.
- Sharing exposes each instance's user list to its peers. Acceptable at
  friends scale; a per-user "hide me from other instances" setting can
  come later.
- Shadow users go through Immich's ordinary permission checks. New checks
  are added only where federation changed the meaning of an action.

### Shadow user accounts

A shadow user is listed in a federation table (user ID, peer, handle);
Immich's `user` table is unchanged.

**Email** is the handle under the reserved `.invalid` top-level domain
(RFC 2606), for example `bob@b.example.invalid`. Never the person's real
address, because the local instance would otherwise:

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
and the trusted-instance list, not through the admin pages.

## Shadow albums

For each remote album a local user belongs to, the local instance holds:

- An album row, owned by the shadow user of the real owner.
- Membership rows for all members, with their roles.
- Asset rows with remote URIs, each owned by its contributor's shadow user.
- A federation-table row recording the album's home instance.

### Indirect shadow users

A co-member or contributor on an instance this one does not list still
needs a user row, because asset owners and album members must be real
users. These **indirect shadow users** come from the album's home
instance and are used only to fill in owner and member fields for that
album. They never appear in the share picker and cannot receive shares
or invites (see Trust). If the two instances later become peers, the row
becomes an ordinary shadow user; user IDs are reused, so it is the same
row.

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

- **IDs are reused.** Album and asset UUIDs are the same on every instance.
  Sync is idempotent, and one asset arriving through two albums is one row.
- **Upserts are guarded.** A peer may only create or change rows owned by
  its own shadow users, plus, as an album's home instance, that album's
  rows and the indirect shadow users and asset rows it vouches for.
- **One album per instance.** Two local members of the same remote album
  share one album row. The album is removed when its last local member is.
- **Shadow albums are read replicas.** Every change is sent to the home
  instance first and applied locally only after it is accepted.

## Remote assets

A remote asset's `originalPath`, and its thumbnail and preview paths, hold a
URI such as `fedimmich://peer/asset-id/original.jpg`. The file extension is
kept at the end.

### Resolver

One function turns a stored path into a local path. Local paths pass
through. Remote URIs are fetched into an on-disk LRU cache. It is called in
the repository layer, so services stay unaware of where a file lives, and
the same bytes come back regardless of origin.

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

Treating remote content differently in clients, such as marking an
asset's origin, is a stretch goal.

Requirements:

- Writes to a remote URI are rejected.
- Cache entries are pinned while in use.
- User-requested bulk reads (album zip download, copy to my library) stream
  past the cache.

### Processing

The origin instance processes its own assets and publishes the results.
Remote rows arrive complete, so the receiving instance has no processing to
do.

- Job queries select assets missing a result unless `force` is set
  (`repositories/asset-job.repository.ts`). Complete rows are skipped.
- Force runs need a "not remote" predicate.
- Storage-template migration and integrity checks must skip remote assets.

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
- **Cursor**: held by the pulling side and sent with each request.
- **Poke**: on change, the source sends a small "you have changes" request.
  A slow scheduled poll covers lost pokes.
- **Backfill**: triggered when a shadow user joins an album, as Immich does
  for users (`getBackfill` in `repositories/sync.repository.ts`).

Immich's existing stream is not reused directly because (all verified):

- It rejects API keys and stores checkpoints per session.
- Its user stream sends every user on the instance, with email.
- It carries no file path and no federated handle.
- A live photo's video half is not in the album, so it is not sent.
- `checksumAlgorithm`, a required asset column, is not in the payload.

The peer stream carries: albums, membership, co-member users with their
federated handles, assets (including live-photo video halves), file rows,
edit records, video stream analysis, EXIF, album-to-asset links, and
deletes.

### Writes

Clients only talk to their own instance, so the local server makes the
call on the user's behalf. It always goes straight to the album's home
instance, recorded in the shadow album's federation row. Writes are never
relayed through another member's instance.

- **Album writes** (add or remove assets, rename, comment, like, invite,
  leave) are calls to a small server-to-server API on the home instance,
  one operation each. The API is versioned separately from Immich's own
  API, and peers cannot reach any other Immich endpoint through it.
- Each call names the shadow user it acts as. The home instance checks
  that the user belongs to the signing peer, then runs Immich's normal
  service code and permission check as that user.
- The decision "this album's home is a peer, call it instead of writing
  locally" is made in one place, not per endpoint.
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

### Invites

The one message that must survive a peer being offline. Stored in an outbox
table and retried.

**The album's home instance decides who can join.** A new member must be
a local user of the home instance or a user on one of its peers.
Whoever sends the invite, it goes to the home instance, which checks
that and the album's invite setting. There is no automatic peering: to
bring in a friend from an instance the home does not trust, the home's
admin and the friend's admin must list each other first. Users cannot
be smuggled in through a member on another instance.

Contributors' instances are not peered with the new member's instance;
bytes reach it through grants (see Transitive access). By the time a new
member can add anything, their instance has synced the album and knows
the origin of every asset in it.

**Picking users for someone else's album.** When Bob (B) adds people to
Dan's album (home A), the candidates are the users B knows about that A
would accept: the intersection of B's local and shadow users with A's
local users and A's peers. B gets A's peer list from A for this. A does
not publish its peers' directories to B, since those admins never agreed
to share them with B.

- Web: the share picker loads candidates from the server
  (`AddUsersModal.svelte` takes the loader as a parameter), so for a
  remote album it uses an album-scoped list.
- Mobile, unmodified: shows all users; the server refuses ineligible
  ones when the invite is submitted.

The same split applies to indirect shadow users. Web's picker comes from
`GET /users`, which the server filters. Mobile's picker lists every row
of its local user table (`presentation/pages/user_selection.page.dart`),
filled by the user sync stream. That table also supplies names for album
members and asset owners, so indirect shadow users stay in the stream;
mobile users can pick them, and the server refuses the share. Filtering
in the mobile app is part of the client stretch goal.

The server-side refusal is the real boundary; the scoped list is
convenience.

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
3. **C to A.** C asks for a grant for album X, acting as Carol's shadow
   user, signed with C's key. A runs its normal `AlbumRead` check as that
   user and returns a grant signed by A: issuer A, audience B, holder C,
   album X, valid for one hour.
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
album per hour covers every fetch.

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

### Policy

- Contributing an asset to an album is consent for it to reach whoever the
  album's inviters add, on the home instance or its peers.
- Each album has a setting for who may invite people from other instances.
  Default: owner only. The `AlbumShare` permission passes for editors as
  well as the owner (`utils/access.ts`); which endpoints use it is unchecked.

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
- C learns B's address from the contributor's handle in A's sync stream.
  B learns C's from the grant.
- An album's home instance sees all of its metadata, and vouches for its
  members to every origin instance. C shows Bob as `bob@b.example`
  because A says so; C never checks with B.
- **Indirect shadow users cannot receive new shares** (see Shadow
  albums). C refuses shares and invites to users whose instance it does
  not list, and leaves them out of the share picker.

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
- Which background jobs must skip remote assets (forced runs, storage
  template migration, integrity checks). The design is to make them fail
  safe centrally: the storage repository refuses moves of remote paths
  and turns their deletes into cache evictions.
- The other user properties a shadow user needs, and what each holds.
  For example, the name could be the full handle.

## Repository layout

This repository is a fork of Immich. `main` is based on an upstream release
tag (currently `v3.4.2`) with fedimmich commits on top, and is rebased onto
each new release. The `upstream` remote is `immich-app/immich`. Files that
belong only to fedimmich live under `fedimmich/` to avoid conflicts with
upstream paths.
