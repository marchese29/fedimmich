# Cycle 24

Scope in [roadmap.md](../roadmap.md), epic 5 tasks 4–5.

## Grant guard (2026-12-07)

- **A grant route admits a holder that is not on the list.** The
  grant's issuer must be listed (or be this instance); the holder's key
  is fetched from its key document only after the grant verifies and
  the request's `keyid` names the holder.
- **Two refusal codes:** `401 bad_grant` for anything wrong with the
  grant, `401 bad_signature` for the holder's request signature.
- **The grant travels in `Fedimmich-Grant`,** outside the request
  signature.
- **The peer client calls an unlisted instance when it carries a
  grant** (one sentence of task 6, pulled forward for the three-way
  spec: C presents A's grant to B through `hello/grant`).

## Asset route (2026-12-07)

- **`GET federation/v1/assets/:id/:file` serves a file behind a
  grant.** The grant's album is a local album when this instance
  issued it, else the copy of the issuer's album, looked up by issuer;
  a local asset is served if it is in that album or is the video of a
  live photo that is.
- **Every refusal is `404 no_file`,** a file missing on disk included,
  so the answer does not tell which assets exist. The log says why.
- **The file is read from disk, never through the resolver,** so a
  remote path is refused rather than fetched, and `Range` works.
- **The current file is served whatever version the name asks for;**
  the type and `-edited` pick the `asset_file` row.
