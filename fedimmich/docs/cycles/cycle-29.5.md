# Cycle 29.5

Fork-wide cleanup, in three pull requests.

## 29.5a: names and the flaky test

- **A field is its class name in lower camel case.** `db` and `logger`
  are exempt. `RoutedAlbumService` uses the `shadowUserRepository` that
  Immich's `BaseService` already injects, not a second copy.
- **"Held" no longer names a lookup.** `localIdsOf`, `localAssetIdOf`,
  `localUserIdOf`, `assetIdOf` and `userIdOf` answer "does this instance
  have a row for it"; skip reasons say "not known". "Held" stays for
  held sync responses, held grants and locks.
- **The hold test no longer compares to the exact deadline.** A timer
  may fire a millisecond early against `Date.now()`, so the test asserts
  that `waitForChange` ran to its deadline and that at least 250 ms of
  300 passed.
