# fedimmich design

Status: brainstorm draft, 2026-11-27. Nothing here is implemented.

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
- **Peer**: another instance this one has a connection with.
- **Shadow user**: a local user row standing in for a person on a peer.
- **Shadow album**: a local album row mirroring an album whose home is a peer.

Example cast: Dan owns an album on A. Bob (instance B) contributed a photo.
Carol (instance C) is a member.

## Identity and connections

- Handles look like `dan@photos.example`. Lookup is by WebFinger.
- Each instance has a keypair, published at a well-known URL.
- A connection between two people is a request/accept handshake. Accepting
  is the consent step.
- Each connected remote person gets a shadow user on the local instance.
  Shadow users cannot log in and own no local storage.
- Shadow users appear in the normal share picker. Sharing with a remote
  person is picking their shadow user.
- Shadow users go through Immich's ordinary permission checks. New checks
  are added only where federation changed the meaning of an action.

## Shadow albums

For each remote album a local user belongs to, the local instance holds:

- An album row, owned by the shadow user of the real owner.
- Membership rows for local members, with their roles.
- Asset rows with remote URIs, each owned by its contributor's shadow user.
- A federation-table row recording the album's home instance.

Rules:

- **IDs are reused.** Album and asset UUIDs are the same on every instance.
  Sync is idempotent, and one asset arriving through two albums is one row.
- **Upserts are guarded.** A peer may only create or change rows owned by
  its own shadow users.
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
federated handles, assets, EXIF, album-to-asset links, and deletes.

### Writes

Adding or removing assets, renaming, commenting, liking, inviting and
leaving are synchronous calls to the album's home instance. Each names the
shadow user it acts as. The home instance checks that the user belongs to
the signing peer, then runs the normal permission check as that user. If
the peer is offline the user sees an error.

### Comments and likes

Not part of Immich's sync stream; clients read them from `/activities`. For
a shadow album, that read is proxied to the home instance.

### Invites

The one message that must survive a peer being offline. Stored in an outbox
table and retried.

## Transitive access

Carol (C) is connected to A, not to B, but the album contains Bob's photo.

- **Metadata** always comes from the album's home instance. C never syncs
  with B.
- **Bytes** come from the origin instance, using a grant:
  1. C asks A for a grant.
  2. A signs "instance C may fetch asset Y as a member of album X", valid
     for about an hour.
  3. C presents the grant to B, signing the request with its own key.
  4. B checks A's signature, that Y is still in album X, and that the
     caller is C.
- **Revocation** is expiry. A stops issuing grants for a removed member; B
  stops honoring them for a withdrawn asset. Cached copies cannot be
  recalled.

Policy:

- Contributing an asset to an album is consent for it to reach whoever the
  album's inviters add, on any instance.
- Each album has a setting for who may invite people from other instances.
  Default: owner only. The `AlbumShare` permission passes for editors as
  well as the owner (`utils/access.ts`); which endpoints use it is unchecked.

## Trust

- An instance is trusted to speak for all of its own users.
- B and C learn each other's addresses through grants.
- An album's home instance sees all of its metadata, and vouches for its
  members to every origin instance.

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

## Open questions

1. Video. Playback needs range requests; the HLS code is unread.
2. Live photos: how the video half is published.
3. Shadow user email. `user.email` is unique, so it must be synthesized
   without colliding with a real local account.
4. How to block shadow users from logging in and uploading.
5. How edited assets are served to non-owners.
6. Whether the mobile sync stream treats shadow rows like any others.
7. How many job queries and write call sites need a remote guard.
8. How much of `sync.repository.ts` is tied to a single user ID.
9. Version skew between peers running different Immich releases.

## Repository layout

This repository is a fork of Immich. `main` is based on an upstream release
tag (currently `v3.4.2`) with fedimmich commits on top, and is rebased onto
each new release. The `upstream` remote is `immich-app/immich`. Files that
belong only to fedimmich live under `fedimmich/` to avoid conflicts with
upstream paths.
