# Cycle 33

Scope in [roadmap.md](../roadmap.md), epic 7 tasks 1 to 3.

## 33b: member side

- **Immich's `addUsers` cannot write the copy.** It checks the copy's roles,
  which may lag the home, and its plain insert fails when the pull added the
  row first.
- **A user created a moment ago can be refused.** The home knows a peer's
  user only once it has pulled their line. The spec waits for Beth among A's
  share candidates for that reason.
- **A removal pulled during the invite can leave the member in the copy.**
  The window is the home's answer in flight. The asset add has the same one.
