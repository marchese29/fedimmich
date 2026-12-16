# Cycle 28

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 1 and 5.

## 28a: home side (2026-12-14)

- **The fork has no permission check of its own for a write.** It finds
  the acting user and Immich's service decides.
- **Immich's refusal goes to the peer unchanged,** not wrapped as
  `write_refused`, so no write route has to remember to wrap it. The
  member side treats any 4xx from a write route as a refusal.

## 28b: member side (2026-12-14)

- **Workflows skip the routing.** Immich builds its own `AlbumService`
  for them (`workflow-execution.service.ts`). They cannot change album
  details today; routing added assets (cycle 30) has to cover it.
- **The copy's permission check still runs after the home accepts.** A
  copy whose roles lag the home's can answer 400 for a change the home
  made; the next pull brings the change in.
- **Only a 4xx without a federation code is Immich's refusal,** not any
  4xx: a `bad_signature` or `not_listed` from the home is a failure to
  reach it. The client only maps codes; the router decides what the user
  sees.
