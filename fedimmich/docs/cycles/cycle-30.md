# Cycle 30

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 3 and 6.

## 30a: home side

- **A photo that is not the caller's own, and that the home does not
  know, is refused.** The member sends a line only for the acting user's
  own photos, so Alice's photo reaches the home as a ref with no line and
  answers `not_found`; the rest of the selection is added. A photo the home
  already knows that the user sees in another of the home's albums passes
  Immich's check and is added.
- **The add route answers 200 with one result per asset, in order.** A
  result carries no ID, so position is the only way to match.
- **`localIdsOf` takes origins and answers a `LocalAssetIds`.** Callers
  read each asset's local ID from it and build no keys.
- **250 assets a request, not 1000.** The home runs about 9 queries per
  line and a live photo is two lines. 250 assets in one call took about
  1.1 s on the Pi.
- **Album permission is checked before any line is stored**, so a viewer
  or a non-member cannot plant asset rows. A line owned by another user or
  instance refuses the whole write.
- **For cycle 31:** locking a contributed photo on the member's instance
  does not reach the home yet.

## 30b: member side

- **Album permission is checked on the member's instance before any
  photo's metadata is read**, so no line leaves for an album the user is
  not an editor of.
- **`PUT /albums/assets` sends each chunk's assets read once for all
  remote albums**, with chunks as the outer loop so only one chunk's lines
  are in memory. Remote albums go before local ones, so an error leaves no
  local album changed. The answer is `success` when any part added,
  `duplicate` when every part already had the assets, and otherwise a
  refusal, so the web says the assets cannot be added rather than that
  they were already there.
- **An own photo that no line can name is refused, and kept out of the
  copy too.** Its original has no file extension, so other instances
  could never fetch it; adding it only locally would show the user a photo
  the album's other members never see.
- **An asset the home accepted is `success` even if a pull linked it to
  the copy first**, so Immich's `duplicate` for it is not passed on.
- **An ID the user cannot share is not sent**; Immich's own check answers
  it with `no_permission` when the copy is added to.
- **The instance that calls itself cannot add Bob's own photo over HTTP**:
  the home sees the line as a local user's. Own photos are tested with a
  fake peer, and the whole path by the e2e spec.
