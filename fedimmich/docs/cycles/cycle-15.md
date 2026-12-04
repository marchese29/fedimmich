# Cycle 15

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Applying a stream (2026-12-03)

Done. Epic 4, task 4. `PeerSyncApplier` consumes a pulled stream in
batches and saves cursors in `fedimmich_peer_cursor`. It handles no line
type itself: handlers plug in per type. Nothing calls it outside tests.

- **Batch rule.** A batch ends at the first acked line at or after 1000
  lines, and is applied in one transaction once buffered. Unacked lines
  at the end of a stream are dropped; the next pull sends them again.
  1000 unacked lines in a row fail the pull.
- **No skipping.** Any error fails the pull: a line that fails its
  schema, an unknown line type, a line type with no handler, or an
  error from a handler. Earlier batches stay. This replaces the roadmap's
  "a line that fails is skipped": per-line skips needed a savepoint per
  line, and the cases worth skipping are better caught by handlers
  checking before they write.
- **`reset` clears the instance's cursors**, so the next pull is a full
  pull. Known gap: rows the peer deleted more than 30 days ago stay here
  until a sweep is designed.

Notes for later cycles:

- **Cycle 17** owns the still whose `livePhotoVideoId` names an asset
  this instance does not hold (moved from cycle 14's note).
