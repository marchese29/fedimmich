# Cycle 28

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 1 and 5.

## 28a: home side (2026-12-14)

- **The fork has no permission check of its own for a write.** It finds
  the acting user and Immich's service decides.
- **Immich's refusal goes to the peer unchanged,** not wrapped as
  `write_refused`, so no write route has to remember to wrap it. The
  member side treats any 4xx from a write route as a refusal.
