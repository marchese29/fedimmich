# Cycle 35

Scope in [roadmap.md](../roadmap.md), cycle 35.

## 35: member side

- **Events are sent when the response ends, not per batch.** A response
  is applied in batches, so sending per batch would repeat an album's
  event. A long backfill sends its events at its end.
- **A `member` line for a local user always refreshes album statistics.**
  A routed add writes the copy and sends no event, so the line that
  follows finds the member already there.
