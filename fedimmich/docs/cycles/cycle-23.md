# Cycle 23

Scope in [roadmap.md](../roadmap.md), epic 5 tasks 2–3.

## Grant format and grant route (2026-12-06)

- **A refusal is `no_grant`, 403,** the same for an unknown album, a
  shadow album, and an album with no member from the caller, so the
  answer does not tell which albums exist.
- **The audience is checked only as an instance name.** The issuer does
  not check that the audience hosts or lists anything.
- **Scope is the sync stream's,** with no upper bound, so a member added
  a moment ago is granted.
- **A two-instance spec was added to this cycle's scope** (B is issued a
  grant by A, C and an unshared album are refused). The three-way hello,
  C presenting A's grant to B, goes at the end of cycle 24.
