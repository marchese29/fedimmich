# Cycle 26

Scope in [roadmap.md](../roadmap.md), epic 5 tasks 9–10.

## Avatars (2026-12-08)

- **An avatar refusal is `404 no_file`,** the same answer as a missing
  asset file: no such or deleted user, a shadow user, no profile image,
  or an image that is not on this instance. The reason is only logged,
  so a peer cannot tell a missing user from one without an image.
- **The route carries no version and no grant.** A listed peer gets the
  user's current image, as it already gets the directory.
- **The fetcher reads `no_file` and an unlisted instance as missing,**
  the `ENOENT` the cache and `sendFile` already answer 404 for. Any
  other failure propagates.
- **No checksum.** The stream carries none for an avatar.

## Three-instance bytes spec (2026-12-10)

- **A byte crosses real instances.** B and C serve the thumbnail and
  original of an asset uploaded on A, whole and by range, and A serves
  Bob's avatar from B. Passed on the first run.
- **The spec finds a remote asset through `POST /search/metadata`
  with `albumIds`.** Immich's album response no longer lists assets.
- **The full run caught a cycle 25 gap.** The admin grant-hello route
  answered 500 for a `bad_grant`, because `BadGrantByPeerError` was not
  mapped to 400. Fixed with a unit test. The grant spec now expects
  `bad_grant` in place of `401`. Not re-run end to end.

## Browser test (2026-12-11)

- **Milestone 1 holds in the web UI.** Dan on A shares an album with
  Bob on B and Carol on C. Each sees it with thumbnails, preview,
  original, video, motion photo and members' avatars. Rename, add and
  removal reach B and C within a second.
- **An open album page needs a reload to show those changes.** Stock
  Immich has no album websocket events, so local members wait the same.
- **B accepts local assets into a shadow album,** which then diverges
  from A. Left for the writes epic.
