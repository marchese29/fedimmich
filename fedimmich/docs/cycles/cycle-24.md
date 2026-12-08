# Cycle 24

Scope in [roadmap.md](../roadmap.md), epic 5 tasks 4–5.

## Grant guard (2026-12-07)

- **A grant route admits a holder that is not on the list.** The
  grant's issuer must be listed (or be this instance); the holder's key
  is fetched from its key document only after the grant verifies and
  the request's `keyid` names the holder.
- **Two refusal codes:** `401 bad_grant` for anything wrong with the
  grant, `401 bad_signature` for the holder's request signature.
- **The grant travels in `Fedimmich-Grant`,** outside the request
  signature.
- **The peer client calls an unlisted instance when it carries a
  grant** (one sentence of task 6, pulled forward for the three-way
  spec: C presents A's grant to B through `hello/grant`).
