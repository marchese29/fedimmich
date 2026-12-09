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
