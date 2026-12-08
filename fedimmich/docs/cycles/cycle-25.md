# Cycle 25

Scope in [roadmap.md](../roadmap.md), epic 5 tasks 6–8.

## Byte calls and held grants (2026-12-08)

- **The fetch interface has no range.** Nothing read a remote file in
  part, and the asset route answers a range past the end with
  `404 no_file`, so a bad range could not be told from a missing file.
  A partial read (real-time streaming, epic 8) adds it back.
- **A byte call asks for `Accept-Encoding: identity`.** Immich's
  `compression()` middleware gzips compressible types, such as an XMP
  sidecar, and drops `Content-Length`, which the call requires.
- **A byte call's 10 s limit is on silence,** before the headers and
  between chunks, never on total time.
- **A held grant is renewed a minute before it expires,** to cover the
  clock difference between instances and a call's wait.
