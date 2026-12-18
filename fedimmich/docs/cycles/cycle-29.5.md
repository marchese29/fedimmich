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

## 29.5b: the sync receiving side

- **Handlers hold records, not IDs.** A repository's `find` returns the
  row the handler decides on (`RemoteAlbum`, `RemoteAsset`, and
  `ShadowUserRecord` from `findForWrite`); the handler calls `create` or
  `update`. `upsert`, `upsertMember`, `getOwner`, `hasMember`, and the asset and shadow-user `isLocal` are gone.
  `update` compares the record with the line and writes only a change.
- **`AlbumUserRepository.upsert` returns whether the member is new**
  (`xmax = 0`), so the member handler invites only on an insert.
- **A run of lines is one call.** `LineHandler.apply` takes the
  consecutive lines of one type; control lines do not end a run.
  `eachLine` adapts a handler that works one line at a time. Link and
  link-delete lines resolve their albums and assets in one query each and
  write one array per album, so 1000 lines cost the queries 10 do.
