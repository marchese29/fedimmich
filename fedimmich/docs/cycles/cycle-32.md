# Cycle 32

Scope in [roadmap.md](../roadmap.md), epic 6 task 9.

## 32b: member side

- **A table of comment ID and album is kept, because the delete names no
  album.** Immich's delete route carries only the comment ID. The member
  records the pair when it lists or creates a comment, and forwards the
  delete to that album's home.
- **Reads answer empty when the home is down.** A list gives no activities
  and statistics give zeros, so the photo view still opens. Writes answer an
  error, since the user would think they went through.
- **A hidden comment can make the count higher than the list.** The home
  counts every comment, and the member drops those whose author or photo it
  cannot map to a local row.
- **The e2e databases run under an init process.** Under load the health
  check overran its timeout and Docker killed its shell. The orphaned
  `pg_isready` went to Postgres, which was PID 1, and when it died Postgres
  took it for a crashed backend and dropped every connection. A server that
  was still booting then exited. The log line is `server process (PID n)
  exited with exit code 2`, from a PID that never opened a connection.
