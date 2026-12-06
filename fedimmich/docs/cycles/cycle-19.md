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

## 19b: streaming call, pull loop, three-instance spec (2026-12-05)

Done. The microservices worker keeps one pull open to each trusted
instance, under a Postgres advisory lock per peer, and applies the
stream as it arrives. The e2e spec shares an album on A and sees B and
C list it, then sees a rename, a second asset and a removed member
arrive.

- **The three-instance stack needs about 6.5 GB.** Each server settles
  near 1.6 GiB and each database near 0.6 GiB after the geodata import.
  Started all at once on an 8 GB machine without swap, it froze the
  machine; started one server at a time, it fits.
- **A peer booting under load trips the 40 s silence limit once.** The
  loop warns, backs off, and logs the recovery; nothing repeats.
