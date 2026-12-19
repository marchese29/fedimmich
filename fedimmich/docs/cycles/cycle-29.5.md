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

## 29.5c: the album write path

- **`PeerWriteService` has no `UserRepository`.** `findAuthUser` returns
  the shadow user's `AuthUser` and `deletedAt` in one query, and the
  service still logs "no user" and "deleted" apart. The acting user is
  now the `authUser` columns, not the full admin row.
- **`originsOf` returns a map by local ID, and an unknown ID is absent.**
  An asset with no remote row is this instance's own only when its path is
  not a `fedimmich://` URI, so a remote asset is never called local.
  `RoutedAlbumService` leaves unknown IDs out of a request and sends
  nothing for a chunk with none left; an unknown cover sends nothing and
  `super.update` refuses it. `ShadowUserRepository.originOf` is unchanged.
