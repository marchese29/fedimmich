# Cycle 19

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## 19a: the sync route holds its response (2026-12-05)

Done. A response that would carry no line is held until a statement
trigger's notification wakes it, or ends with a bare `complete` after
25 seconds. Medium tests cover a link, an album rename and a removed
member ending the hold, and a write to each of the eight tables.

- **A peer sharing only empty albums got an ack line on every pull.**
  The backfill ack was resent while its `upTo` cursor stayed unset, so
  the response could never be held. It is now skipped when the
  checkpoint already holds it.
- **The listener starts on the first sync request**, so the
  microservices worker opens no connection.
