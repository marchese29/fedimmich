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
