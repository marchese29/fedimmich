# Cycle 14

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Peer sync route (2026-12-02)

Done. Epic 4, task 3. `POST /api/federation/v1/sync` takes
`{ "cursors": string[] }`, one ack per line type, and answers in JSON
lines. An instance that lists itself reads its own stream in tests.

- Checkpoints stay with the pulling instance and come with each request.
  An instance restored from backup keeps its name, so checkpoints held
  by the sender would be ahead of its data.
- **Ack rule.** A line without an ack belongs to the next line that has
  one; the puller applies the group, then saves the cursor. A live
  photo's video half and a co-member user line carry no ack. This
  replaces the roadmap's "every line carries an ack".
- A `complete` cursor older than 30 days gets a single `reset` line.
  Immich prunes audit rows at 31.

Notes for later cycles:

- **Cycle 15** applies lines in groups ending at an acked line, and must
  handle a still whose `livePhotoVideoId` names an asset it does not hold.
- **Cycle 16** adds the streaming call to `PeerClient`. Its 10 s timeout
  (`PEER_TIMEOUT_MS`) covers the whole body today, which a large album
  would exceed.
- **Known gap, as in Immich:** a puller that holds cursors but never
  finished a pull has no `complete` cursor, so it is never reset and can
  miss deletes older than 30 days.
