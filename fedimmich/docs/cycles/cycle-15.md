# Cycle 15

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Pulling side of peer sync (2026-12-03)

Done. Epic 4, tasks 4–6. `PeerApplyService.applyBatch(peer, lines)`
applies a pulled stream; nothing calls it outside tests until cycle 16.

- One transaction per batch, under one cluster-wide advisory lock, so
  pulls from two instances take turns and the guards need no row locks.
  Each line runs in a savepoint: a line that fails validation, a guard,
  or a Postgres data or constraint check (SQLSTATE class 22 or 23) is
  skipped and logged, and its ack still moves the cursor. A bad ack, a
  `reset` line or a batch not ending on an ack throws.
- **An album's home is `fedimmich_remote_album`, not its owner row.**
  The roadmap checked the `owner` row, but the album line arrives
  before its members. The home is recorded at creation; a member line
  may only make a shadow user of the home the owner.
- Guards, as built (P is the peer pulled from, L this instance):

  | Line | Written when | Otherwise |
  |---|---|---|
  | `user` of P | No user has the ID, or it is a shadow of P | `user_id_taken` |
  | `user` of another instance | Not L. Absent: created without avatar. Shadow of that instance, off L's list: name updated | Shadow of an instance on the list: `unchanged`. Else `own_instance`, `user_id_taken` |
  | `userDelete` | A shadow of P. Its albums homed at P go first | `not_ours`, quietly |
  | `album` | No album has the ID, or its home is P | `album_not_homed_here` |
  | `albumDelete` | Home is P | quietly |
  | `member` | Home is P, user here. Owner only a shadow of P, and only one | `album_not_homed_here`, `user_missing`, `owner_not_from_home` |
  | `memberDelete` | Home is P. The owner or last local member going removes the album | `album_not_homed_here` |
  | `asset` | Owner a shadow of O, every path at O, ID free or same owner, checksum free; an update needs O = P, or P's album or no album holding it or its still | `owner_missing`, `wrong_origin`, `asset_id_taken`, `duplicate_checksum`, `not_vouched`; a local owner is `unchanged` |
  | `link` | Home is P, asset here | `album_not_homed_here`, `asset_missing` |
  | `linkDelete` | Home is P. Then the shadow asset and its video half go if in no album | `album_not_homed_here` |

- Removing an album also deletes its shadow assets that are in no other
  album, and their video halves, in one statement. A local user's asset
  is never deleted or written.
- A shadow user's handle is now `<userId>@<host>`, and its email the
  slugged name at `<host>.invalid`, or `<handle>.invalid` when that is
  empty or taken.

Notes for later cycles:

- **Cycle 16** calls `applyBatch` per group or batch of groups, reads
  cursors with `PeerCursorRepository.getAll`, decides what `reset` does
  to rows already held, and schedules `clearAvatars`.
- **Cycle 17** raises its events from the `applied` outcomes of
  `member` and `link` lines.
- Known gaps:
  - A shadow asset created by a pull that never sent its link stays
    until its origin deletes it. Nobody can see it.
  - Trash days differ. Immich's trash job hard-deletes a trashed shadow
    asset on L's delay; if the origin restores it later, the row comes
    back without its link.
  - A user who leaves a shadow album here is not reported to its home
    (Epic 6).
