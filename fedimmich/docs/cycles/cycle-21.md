# Cycle 21

Scope in [roadmap.md](../roadmap.md), epic 4 task 13. Last cycle of epic 4.

## Departed instances (2026-12-06)

- **Three changes from the roadmap.** Albums homed at an unlisted
  instance are deleted, with the assets its users own that no album
  holds. Every start sweeps every unlisted instance, with no marker. The
  sweep holds every trusted instance's pull lock.
- **Known limits.**
  - An old process with the old list can pull from the departed instance
    again after the sweep releases its locks, until it stops. The next
    start removes what it wrote.
  - A mistaken edit to the list, then a restart, deletes that instance's
    albums here. Listing it again brings them back by a full pull, with a
    second invite notification per local member.
  - Unlinked assets of listed instances' users still stay (cycle 18).
