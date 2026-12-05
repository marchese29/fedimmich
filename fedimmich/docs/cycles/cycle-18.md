# Cycle 18

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Applying removals (2026-12-05)

Done. `albumDelete`, `memberDelete` and `linkDelete` lines are applied.
A medium test removes a link, a member and then the last local member on
the sender, pulls again, and Immich's album service shows the change.

- **Asset rows are kept.** A removal deletes links, members and albums,
  never assets. An asset line and its link line commit separately, so
  deleting on "no link now" could lose a photo that was only moved to
  another album. A remote asset in no album stays as a row nobody can
  see.
- **Only `albumDelete` and an owner's `userDelete` delete an album.**
  The sender sends `albumDelete` when the last of the puller's users
  leaves, so `memberDelete` only removes the row.
- **A `memberDelete` naming the owner is skipped.** Immich never removes
  an owner, and its trigger would delete the album.
- **Delete lines name their instance**, as their upsert lines do. An
  audit row whose shadow user or remote asset is already gone is sent
  under the sender's own ID and instance; the puller finds nothing and
  skips it. No tombstone table.
- **Gap: unlinked remote asset rows stay** until a sweep is designed.
- **Gap: a third instance's user deleted while still a member stays a
  member here.** Immich writes no `album_user_audit` row on a cascade,
  and the sender's `userDelete` names its own local ID.
