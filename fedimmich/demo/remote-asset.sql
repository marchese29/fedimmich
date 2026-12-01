-- Inserts one remote asset with thumbnail and preview rows, for the phase 1 demo.
-- Usage: psql -v owner=<user uuid> -f remote-asset.sql
--
-- Serve with FEDIMMICH_FAKE_PEER_DIR set to a folder holding, for peer b.example:
--   b.example/<asset id>/original.jpg, thumbnail.jpg, preview.jpg
-- The asset id is fixed below.

\set asset_id '''0a1b2c3d-4e5f-4789-abcd-ef0123456789'''

INSERT INTO asset (
  "id", "ownerId", "type", "originalPath", "fileCreatedAt", "fileModifiedAt",
  "checksum", "checksumAlgorithm", "originalFileName", "localDateTime", "width", "height"
) VALUES (
  :asset_id, :'owner', 'IMAGE', 'fedimmich://b.example/0a1b2c3d-4e5f-4789-abcd-ef0123456789/original.jpg',
  now(), now(), decode('0a1b2c3d4e5f67890abc0a1b2c3d4e5f67890abc', 'hex'), 'sha1', 'remote.jpg', now(), 1000, 1000
);

-- The timeline inner-joins asset_exif.
INSERT INTO asset_exif ("assetId") VALUES (:asset_id);

INSERT INTO asset_file ("assetId", "type", "path") VALUES
  (:asset_id, 'thumbnail', 'fedimmich://b.example/0a1b2c3d-4e5f-4789-abcd-ef0123456789/thumbnail.jpg'),
  (:asset_id, 'preview', 'fedimmich://b.example/0a1b2c3d-4e5f-4789-abcd-ef0123456789/preview.jpg');
