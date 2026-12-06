# Cycle 20

Scope in [roadmap.md](../roadmap.md), epic 4 tasks 10 and 11.

## Notifications and shared-link refusal (2026-12-06)

- **Invite only.** A user added to a shadow album gets the invite and no
  "new media" notice for what arrives with it. The invited (album, user)
  pairs are held in memory for one response.
  - Flaw, accepted: a response that ends early during an album's first
    arrival (dropped connection, worker restart, failed batch, silence
    limit) causes one extra "new media" notice on the next pull. The job
    is deduped per album and user, so the cost is one notice.
  - Photos added between a user's invite and the snapshot that carries
    it raise no "new media" notice for that user.
- **Events are raised after the batch commits.** Delivery is at most
  once: a crash between the write and the emit loses the notice, as in
  Immich's own album service. A replayed line writes no row and raises
  nothing.
- **The e2e run now takes about 6 minutes.** Immich queues the album
  update with a 5 minute delay, and the spec waits it out.
- **Task 11 changed: single-photo links are refused too.** Immich's
  `AssetShare` passes for any album member, so refusing album links
  alone left a hole.
