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
