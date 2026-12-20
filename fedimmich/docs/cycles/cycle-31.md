# Cycle 31

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 7 and 8.

## 31a: member side

- **The line is sent again when the member links the photo locally, not
  only on later changes.** The add request reads the photo before the home
  answers, so a thumbnail written in that gap could fall behind the update
  cursor and never be sent. The cost is one repeat line per contributed
  photo, which the home drops by its hash.

## 31d: home side

- **The home signs its own grant with no scope check.** It found the
  asset in the album itself, and the origin refuses an album it does not
  know, so a check would repeat what the query already settled.

## 31e: home side

- **A deleted asset keeps its origin row, marked deleted, with no foreign
  key to the asset.** The link delete the home sends to other members
  names the asset by its origin, and the row is the only place that is
  kept. The unique index covers live rows only, so the same remote ID can
  arrive again as a new asset. The sweep of unlinked assets skips marked
  rows, or it would never finish.
- **Immich's trash job hard-deletes remote assets.** It removes a trashed
  asset after the trash delay, through Immich's own repository. With no
  foreign key that would leave a live row for a missing asset, and the
  owner's instance decides when the photo goes. The job's stream now
  skips remote assets.

## 31c: member side

- **The single-photo lock is refused, not made to remove the photo from
  its albums.** Only the bulk route does that, in Immich's code. Making
  the single route do it too would change Immich's behaviour for every
  photo. A refusal changes nothing, and only touches photos in an album
  of another instance.
