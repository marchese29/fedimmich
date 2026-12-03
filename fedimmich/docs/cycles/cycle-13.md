# Cycle 13

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Peer sync payloads and queries (2026-12-02)

Done. Epic 4, tasks 1–2. Nothing calls this outside tests yet.

- An album is in a peer's scope when its owner is local and one of the
  peer's users joined it before `nowId`. Only an album's home instance
  sends it.
- An asset's `changeId` is the greatest of its own `updateId`, its
  EXIF's, its files', its edits', and its edit deletes'. A change to
  any part resends the whole asset line.
- Local paths become `fedimmich://<instance>/<asset-id>/<file>`:

  | File | Unedited | Edited |
  |---|---|---|
  | original | `original.<ext>` | — |
  | fullsize | `fullsize.<ext>` | `fullsize-edited.<ext>` |
  | preview | `preview.<ext>` | `preview-edited.<ext>` |
  | thumbnail | `thumbnail.<ext>` | `thumbnail-edited.<ext>` |
  | sidecar | `sidecar.<ext>` | `sidecar-edited.<ext>` |
  | encoded_video | `encoded-video.<ext>` | `encoded-video-edited.<ext>` |

  A file that cannot be named is left out; an asset whose original
  cannot be named is not sent.
