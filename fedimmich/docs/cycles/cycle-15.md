# Cycle 15

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Applying a stream (2026-12-03)

Done. Epic 4, task 4. `PeerSyncApplier` consumes a pulled stream in
batches and saves cursors in `fedimmich_peer_cursor`. It handles no line
type itself: handlers plug in per type. Nothing calls it outside tests.

- **Batch rule.** A batch ends at the first acked line at or after 50
  lines, and is applied in one transaction once buffered. Unacked lines
  at the end of a stream are dropped; the next pull sends them again.
  1000 unacked lines in a row fail the pull.
- **Skip rule.** Only a line's own failure is skipped: its schema, a
  `LineRefusedError` from its handler, or a Postgres error of class 22
  or 23. Each line runs in a savepoint, so a skip rolls back that line
  alone, and its ack still moves the cursor. Anything else, including a
  line type with no handler, fails the batch; earlier batches stay.
- **`reset` clears the instance's cursors**, so the next pull is a full
  pull. Known gap: rows the peer deleted more than 30 days ago stay here
  until a sweep is designed.

Notes for later cycles:

- **Cycle 17** owns the still whose `livePhotoVideoId` names an asset
  this instance does not hold (moved from cycle 14's note).
