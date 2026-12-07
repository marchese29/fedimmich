# Remote content cache design

Status: design draft, 2026-11-28. No questions are open.
Nothing here is implemented.

Part of [design.md](design.md), under Remote assets. This covers Epic 1
tasks 3 to 5 in the [roadmap](roadmap.md). Source references are to the fork at `v3.4.2`, paths relative to
`server/src/`.

## What the cache is for

A remote asset's stored path is a URI such as
`fedimmich://peer/asset-id/original.jpg`. Immich serves files by local
path (`res.sendFile` in `utils/file.ts`). The cache holds local copies of
remote files so that the resolver can swap the URI for a local path at
read time. Caching a file never changes the stored path.

## Requirements

1. **Size cap**, evicting the oldest downloads first.
2. **A file in use is not taken from its reader.**
3. **Writes are atomic.** A reader never sees a partial file.
4. **One download per URI per process** when several requests miss
   together. Two processes may each download the same file once.
5. **Bulk reads bypass the cache** (album zip, copy to library). They
   stream from the peer and store nothing.
6. **Many processes share one cache.** Immich runs API and microservices
   workers, often as separate containers on one volume. Nothing may
   assume a single process.
7. **A crash leaves nothing broken.** It may leave garbage. Collecting
   it is best effort.

## Settled

Each was decided in discussion on 2026-11-28.

| Decision | Reason |
|---|---|
| Code lives in `server/src/fedimmich/`, with specs beside it | The server's tsconfig, lint, test runner and Dockerfile cover only `server/`. A new directory there cannot conflict on rebase. |
| CI is deferred | Tests run locally until there is something substantial for CI to test. |
| No new npm dependency | `cacache` has no size cap. `lru-cache` and `mnemonist` are in-memory. A dependency also means editing `server/package.json` and `pnpm-lock.yaml` on every rebase. |
| Cache files are write-once | A file is created whole by atomic `rename`, never modified, later deleted. So there is never a writer for readers to lock out; the only thing a reader needs protection from is the delete. |
| A reader's safety does not depend on a clock | A pin that expires can be lost by a stalled process. Time may decide what is garbage, never whether a live reader is protected. |
| Pins are hard links, one per reader | `link()` is atomic and the filesystem counts the readers. Deleting the cache's own name for a file cannot hurt a reader: the bytes stay until the last link is gone. No reader/evictor lock is needed. |
| A crashed process's leftovers are recognised by age | Pin links and temp files carry their creation time in their name. One older than 24 hours is garbage. No liveness check. |
| The download lock covers the remote download only | Readers of a cached file never take it. |
| Callers use `withLocalFile(path, fn)` | Matches `databaseRepository.withLock(lock, callback)`, and a caller cannot forget to release. A handle form exists only for streams that outlive the call. |
| The index lives in Postgres | See the next section. |
| Fork tables use a separate migrator | Own migrations folder and migrations table under `server/src/fedimmich/`, run right after Immich's at startup. Tables are named `fedimmich_*`. Details under Decisions, 8. Applies to every federation table, not only the cache. |

## Why the index is in Postgres

Eviction needs two facts: the cache's total size, and which files are
oldest. Both need a view across every file. That view can live in
three places.

| Place | Verdict |
|---|---|
| Process memory | Ruled out. Processes share the cache and would each hold a different view. |
| The directory itself | Works, but the only way to read it is to walk every file. No syscall returns a directory's size or its oldest file. Making walks rare needs a shared running-total file and a low-water mark. |
| A database table | Total and oldest are queries. Safe across processes by nature. |

Mastodon's remote media cache makes the same choice: a Postgres row per
cached file.

Costs accepted with this choice:

- The cache depends on Postgres. Immich cannot run without it, so this
  adds no new way for serving to fail.
- A cached read costs a query. Immich already runs several per request
  for authentication and access checks.
- The cache's index tests need a database.

## Design

This section is the design as decided. The reasoning for each choice,
and the options turned down, are under Decisions at the end.

### Table

One row per cached URI.

| Column | Holds |
|---|---|
| `id` | UUID, chosen by the downloader. Leads the file's name on disk. |
| `uri` | The `fedimmich://` URI. Unique. |
| `state` | `downloading` or `ready` |
| `size` | Bytes. Set when the row becomes `ready`. |
| `createdAt` | When the download started. Eviction order. |

### Disk layout

```
<cache>/files/<peer>/<id 0-1>/<id 2-3>/<id>-<file>   the bytes, one name per row
<cache>/pins/<epoch-ms>-<random>.<ext>               one hard link per reader
<cache>/tmp/<epoch-ms>-<random>                      downloads in progress
```

For example:

```
files/b.example/3f/a2/3fa2b1c4-…-original.jpg
files/b.example/9c/01/9c01e7d2-…-thumbnail-1796500000000.webp
files/b.example/5d/77/5d77a0f3-…-avatar.jpg
```

The row ID makes the name unique. The rest is there for a person
looking at the disk:

- `<peer>` is the URI's peer, with a port's `:` written as `_` so the
  cache also works on filesystems that refuse colons. `ls files/` lists
  the peers content is held from, and `du` on one directory gives a
  peer's share of the cache.
- `<file>` is the last segment of an asset URI (`original.jpg`,
  `thumbnail-1796500000000.webp`), or `avatar.<ext>` for an avatar URI.

Rules for the readable parts:

- They are decoration. Code finds a file through the index and builds
  its path from the row's `id` and `uri`; it never parses a name.
- A peer chooses these strings, so they are taken only from a URI the
  URI module has parsed. That module limits the peer to a lowercase
  host and port, and the file to letters, digits, `.`, `_` and `-`.
- The remote asset ID is left out. It is a second opaque UUID, and the
  index answers "which file is asset X".

Under each peer, files nest by the first two and next two characters of
the ID, the same scheme Immich uses for thumbnails and encoded videos
(`StorageCore.getNestedFolder`, `cores/storage.core.ts:356`). The
filesystems that qualify here would cope with a flat directory, but
matching Immich costs one `mkdir` and keeps the cache familiar to
anyone who knows Immich's folders.

A row ID is never reused, so a file name is never reused. A file that
is evicted and downloaded again gets a new row and a new name.

### Read, when cached

1. Look up the row by URI.
2. `link` the file into `pins/` and serve from the link.
3. When the caller finishes, unlink the pin.

A cached read writes nothing to the database.

If step 2 finds no file, the row is wrong: delete it and treat the read
as a miss.

### Read, when not cached

1. Try to insert a `downloading` row. The unique `uri` lets one
   process win the insert; the download goes ahead either way.
2. The downloader streams to a file under `tmp/`, checks the length
   against the one the peer gave, links its own pin from the temp
   file, and renames the temp file to its final name.
3. It marks the row `ready` with its size.
4. A process that already has a download in flight for the URI shares
   its promise. A process that finds another process's `downloading`
   row downloads its own copy. Nobody polls or waits on another
   process.

Pinning before the rename means eviction cannot take the file between
download and first use.

A failed or short download deletes the temp file and the row, and the
error goes to the waiters in that process.

**Two downloads of one file.** Step 3 succeeds only while the row is
still `downloading`; it sets the row's `id` to the finisher's. The
first downloader to finish wins. A downloader that finishes second
deletes its file, which no row names. Its own caller is still served,
from the pin it linked in step 2.

**A download that never finishes.** A process can die mid-download and
leave its `downloading` row behind. The next read, in any process,
downloads its own copy and marks the row `ready` over the dead one.
Nothing times out, so a stale row costs one extra download and nothing
else.

The cost of this rule is that two processes that miss together both
download. That wastes bandwidth and nothing else, because the first to
finish wins and the other is discarded.

### Eviction

After a download completes, and after its caller has its file:

1. Take the eviction lock, a Postgres advisory lock held for the
   transaction. One evictor runs at a time across all processes; the
   others wait for it.
2. Sum `size` over `ready` rows and, in the same statement, delete the
   rows with the oldest `createdAt` until the excess is covered.
4. Unlink those files.
5. Delete pin links and temp files older than 24 hours. Both carry
   their creation time in their name, and `pins/` and `tmp/` are small
   flat directories, so this is two directory listings. The age is
   read from the name, so no file is opened or `stat`ed.

Eviction does not delay the request. The download's caller gets its
file first; eviction then runs in the same process as a task nobody
waits for, and its errors are logged, not returned. A process runs one
eviction at a time, so each process holds at most one connection
waiting for the lock. An evictor sums only once it holds the lock, so
it counts every download that finished while it waited, and the last
eviction of a burst leaves the cache within its cap.

If eviction fails or the process dies:

- Before the row delete: nothing is lost. The cache stays over its cap
  until the next download runs eviction again.
- After the row delete, before the unlink: a file with no row. It is
  not counted in the total, so it takes space outside the cap. Nothing
  removes it; see After a crash.

No walk, no low-water mark, no schedule. The cap is exact apart from
bytes still held by pins.

### Explicit eviction

`evict(uri)` deletes the row and unlinks the file. The write guards
(roadmap, epic 1 task 7) call it where Immich would delete a file. The
peer sync stream calls it for a derived file's old URI when a new
version arrives (design, under Remote assets).

### After a crash

| Crash point | Left behind | Cleaned up by |
|---|---|---|
| During download | A `downloading` row and a temp file | The row: the next read downloads again and marks it `ready`. The temp file: age, at the next eviction. |
| After rename, before `ready` | A `downloading` row and a complete file. The next download uses a new ID, so no row will name the file. | The row: the next read. The file: nothing. |
| While reading | A pin link | Age, at the next eviction |
| During eviction, after the row delete | A file with no row | Nothing |

The database is the authority, and repair is best effort:

- **A row with no file** is found by the first read of it. That read
  deletes the row and carries on as a miss.
- **A file with no row** is never found, because nothing looks a file
  up except through its row. It stays on disk outside the cap. Both
  ways to make one need a crash inside a window of a few milliseconds,
  or a failed `unlink`.

There is no walk of the cache. If files with no row are ever seen to
add up, the fix is a job that walks `files/` and deletes what the index
does not name; it can be added without changing anything else.

### Use of time

Two places, neither of which protects a live reader:

- `createdAt`, for eviction order.
- The 24-hour age for leftover pins and temp files.

### Requirements

- The cache directory is on a filesystem with hard links (ext4, xfs,
  btrfs, zfs, NFS; not exFAT or some SMB mounts). Checked at startup,
  with a clear error.
- The cache directory is configurable, and outside the folders Immich's
  untracked-files check scans (`encoded-video`, `library`, `upload`,
  `thumbs`; `services/integrity.service.ts`).

### Limits, accepted

- An explicit `evict`, and eviction for space, unlink a file's main
  name at once. A reader holding a pin is unaffected.
- A reader holding a pin for more than 24 hours loses the link. A file
  it already has open keeps streaming on Linux.

## Lessons from Mastodon

From Mastodon's source (`media_proxy_controller.rb`,
`vacuum/media_attachments_vacuum.rb`, `media_attachment.rb`,
`concerns/lockable.rb`), read 2026-11-28.

| Concern | Mastodon | Here |
|---|---|---|
| Index | Postgres row per media file | Same |
| Requests miss together | Redis lock per media ID. The loser gets an error and retries. The winner rechecks after taking the lock. | Shared promise within a process; each process downloads its own copy, first to finish wins |
| Download holder crashes | Lock auto-releases after 15 minutes | The next read downloads; no lock to expire |
| Eviction | By age since download, in a scheduled job. Off by default. No size cap. | Size cap, oldest download first, after each download |
| Last-use tracking | None | None |
| Protection while reading | None | Hard-link pins |

What we take: the database index, eviction by download time with no
last-use tracking. What we do differently: a size cap, because
Mastodon's cache has no bound on disk use, and pins, because Immich
serves bytes through the application where Mastodon mostly redirects to
a static file.

## Decisions

Each question the first draft left open, with the options considered
and the one chosen. All were decided in discussion on 2026-11-28.

### 1. File names

**Decided 2026-11-28: the row ID, in a directory per peer, followed by
the URI's file name.** The form is under Disk layout.

- **Row ID** (chosen). No hashing. A name is never reused, which
  removes a race between an old file being deleted and a new download
  of the same URI. A file cannot be matched to its URI without the
  database; the peer directory and the file-name suffix are added so a
  person can still tell whose file it is and what kind.
- **Row ID with the peer in the file name** instead of a directory.
  Keeps the tree identical to Immich's. Loses `du` per peer, and a long
  host name can pass the 255-byte limit on a file name.
- **Hash of the URI.** A file can be found from its URI alone. A
  re-download reuses the name of a file that may still be mid-delete.

### 2. Recording last use

**Decided 2026-11-28: never. Eviction is in download order.**

- **Never** (chosen; Mastodon does the same). A cached read writes
  nothing to the database. Cost: a file that is viewed often is still
  evicted when it becomes the oldest download, and the next view
  fetches it from the peer again. That is one extra fetch per popular
  file each time the cache turns over, and none while the cache is
  under its cap. Tracking last use is an optimisation with no usage
  data behind it yet. It can be added later without breaking anything:
  one column, filled from `createdAt`, and one update on read.
- **Only when the stored time is over an hour old.** At most one write
  per file per hour. Least-recently-used order, accurate to the hour.
- **Every read.** Exact order. A database write per thumbnail request;
  scrolling a grid is hundreds.

When to revisit: if a burst of large downloads (originals, videos) is
seen pushing out thumbnails that are in daily use.

### 3. One download per URI across processes, and a dead downloader

**Decided 2026-11-29: no waiting across processes.** A process that
finds another process's `downloading` row downloads its own copy, and
the first to finish wins. This replaces the 2026-11-28 choice, the
timeout, which is kept below as turned down. The rule is under Read,
when not cached.

- **No waiting across processes** (chosen 2026-11-29). The
  `downloading` row only records that a download began; nobody polls
  it and no timeout reads it. Cost: two processes that miss together
  both download, which wastes bandwidth only, and a dead process's row
  costs one extra download. Gains: no polling, no timeout setting, no
  take-over step.
- **Row state with a timeout from the start time** (chosen 2026-11-28,
  turned down). The
  `downloading` row is the lock. A waiter in another process that finds
  it older than the timeout downloads the file itself; the first to
  finish wins. The downloader does nothing extra. Cost: a live download
  slower than the timeout can be duplicated, which wastes bandwidth
  only.
- **Row state with a progress time.** The downloader updates a
  `progressAt` column every few seconds, and a waiter takes over after
  30 seconds without progress. Tells slow from dead, so it never
  duplicates a live download. Cost: a timer and repeated database
  writes in every download, for a case (two processes wanting the same
  large file) that should be rare. The earlier 30-second agreement is
  replaced by the chosen rule.
- **Postgres advisory lock held for the download.** Waiters block in
  the database, with no polling. Postgres releases the lock the moment
  the holder's connection dies, so there is no timeout at all. Cost:
  the downloader and every waiting process each hold a database
  connection for the whole download. Immich sets no pool size, so the
  driver's default applies, which I believe is 10; a few slow downloads
  could starve ordinary queries. Would need a cap on concurrent
  downloads.
- **Lock file**, as designed before the index moved. Works, but keeps a
  second locking mechanism beside the database.

### 4. Pins

**Decided 2026-11-28: hard links.** Re-examined once the index moved to
Postgres; the alternatives are kept here for the reasoning.

- **Hard links** (chosen). Two syscalls per read, no database write.
  Eviction never has to check for readers.
- **Rows.** A pin is a row referencing the cache entry; unpin deletes
  it. Correct: the foreign key makes a pin on an evicted entry fail,
  and eviction skips entries with pins. One mechanism instead of two,
  and no hard-link requirement on the filesystem. Cost: two database
  writes on every read of a remote file, thumbnails included.
  Leftovers still need an age rule. A counter column instead of rows
  cannot work: after a crash nothing says which increments are dead.
  Postgres undoes an increment automatically only while it is
  uncommitted, and an uncommitted increment is invisible to the
  evictor.
- **A shared row lock held for the read.** What Postgres does release
  for any reason, crash included, is a lock. Readers take
  `SELECT ... FOR SHARE` on the entry, any number at once; eviction
  deletes with `SKIP LOCKED` and so passes over entries being read. No
  count, no leftovers, no age rule. Cost: every read in flight holds a
  database connection and an open transaction until its bytes are
  sent. A video stream holds both for its whole length, and a grid of
  thumbnails can take the whole pool (the driver's default, which I
  believe is 10).
- **No pins.** After a reader opens the file, deleting it is harmless
  on Linux. Pins only cover the few milliseconds between looking the
  file up and opening it. Mastodon runs without them.

### 5. When eviction runs

**Decided 2026-11-28: after each completed download,** without delaying
the request. Details under Eviction.

- **After each completed download** (chosen). With an index this
  is two cheap queries, so there is no reason to batch. The cap is
  exact and needs no buffer setting.
- **A scheduled job.** The cap becomes a target. Only worth it if the
  per-download queries prove costly.

### 6. Database and disk disagree

**Decided 2026-11-28: the database wins, repair happens when a read
finds a problem, and there is no reconcile job.** Details under After a
crash.

- **Repair on read only** (chosen). A row with no file is deleted by
  the read that finds it. Leftover pins and temp files are removed by
  age at eviction, which lists two small directories. A file with no
  row is not removed; it needs a crash inside a window of a few
  milliseconds, so they should be rare.
- **A reconcile job** that walks the cache and deletes files the index
  does not name. Catches everything. Costs a job, registered in
  upstream files, for garbage not yet seen to matter. Can be added
  later, on a schedule or on demand.

### 7. Link to Immich's rows

**Decided 2026-11-28: key by URI, no foreign key.**

- **Key by URI, no foreign key** (chosen). A remote URI can appear
  in three tables (`asset.originalPath`, `asset_file.path`,
  `user.profileImagePath`), so there is no single row to reference.
  When Immich deletes one of those, its file delete becomes
  `evict(uri)` (roadmap, epic 1 task 7). A missed evict is harmless:
  the file is evicted when it becomes the oldest download.

### 8. Where fork tables and migrations live

**Decided 2026-11-28: a separate migrator for the fork.** Kept here for
the reasoning. It applies to every federation table in the main design.

Verified:

- Immich's migrations are listed in `schema/migrations/ORDER`, a file
  kept so that two branches adding a migration conflict in git. Every
  rebase onto a release with new migrations would conflict there.
- In production the migrator refuses to run a migration that sorts
  before one already applied (`allowUnorderedMigrations` is on only in
  development, `repositories/database.repository.ts:508`). Upstream
  `main` already holds migrations dated before today that are not in
  `v3.4.2`. A fork migration dated today, once applied, would block
  those on the next rebase.
- Tables are registered in `schema/index.ts`, an upstream file.
- At startup Immich warns about schema drift
  (`services/database.service.ts:131`). It is a warning, not a failure,
  and it ignores tables that exist in the database but not in Immich's
  schema (`tables: { ignoreExtra: true }`,
  `repositories/database.repository.ts:286`). It does not ignore extra
  constraints or functions.
- Immich runs its migrations in one place at startup
  (`runMigrations()`, called from `services/database.service.ts`),
  under the `Migrations` database lock.

Options:

- **A separate migrator for the fork** (chosen). Kysely's migrator
  takes a folder and a migrations-table name. The fork gets its own of
  each, under `server/src/fedimmich/`, run right after Immich's at
  startup, inside the same lock. That is a one-line edit to
  `runMigrations()` in `repositories/database.repository.ts`, so its
  other two callers, restore from backup and the medium tests' setup,
  run the fork's migrations too. Fork tables are named `fedimmich_*`.
  Upstream's ordering never involves ours. The drift check ignores
  extra tables. Not yet verified: whether it warns about constraints
  on them (primary keys, unique indexes); known only by running it.
- **Add to Immich's migrations.** No new mechanism. A conflict on each
  rebase, and the ordering hazard above.

### 9. Testing

**Decided 2026-11-28: an index interface with two implementations.**

- **An index interface with two implementations** (chosen). The
  Postgres one is tested by medium tests against a real database,
  including two connections racing. An in-memory one backs unit tests
  of the file logic: pins, atomic writes, eviction order. Medium tests
  need Docker on the development machine, since there is no CI yet.
- **Medium tests only.** No fake to drift from the real thing. Every
  cache test needs the database container.
