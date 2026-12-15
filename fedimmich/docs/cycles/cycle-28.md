# Cycle 28

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 1 and 5.

## 28a: home side (2026-12-14)

- **The fork has no permission check of its own for a write.** It finds
  the acting user and Immich's service decides.
- **Immich's refusal message goes to the peer,** as the message of
  `write_refused`, so the user on the other instance can be shown it.
