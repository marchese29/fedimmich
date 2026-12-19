# Cycle 31

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 7 and 8.

## 31a: member side

- **The line is sent again when the member links the photo locally, not
  only on later changes.** The add request reads the photo before the home
  answers, so a thumbnail written in that gap could fall behind the update
  cursor and never be sent. The cost is one repeat line per contributed
  photo, which the home drops by its hash.
