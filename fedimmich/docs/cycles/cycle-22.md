# Cycle 22

Scope in [roadmap.md](../roadmap.md), epic 5 task 1.

## Versioned file names (2026-12-06)

- **Sidecars carry the version too.** Every `asset_file` type is named
  the same way, with no per-type rule.
- **The pull waits for a batch's evictions,** one path at a time,
  before the next batch. A failed eviction is logged and the pull goes
  on.
- **The after-commit channel is renamed** from notices and notifiers to
  effects and an effect runner, now that it evicts as well as notifies.
- **Known gap.** A `user` line with a new avatar URI evicts nothing,
  so the old avatar stays cached until the size cap removes it.
