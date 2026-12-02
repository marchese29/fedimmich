-- Inserts two shadow users: Bob on b.example and Carol on c.example.
-- Usage: psql -f shadow-users.sql
--
-- With FEDIMMICH_TRUSTED_INSTANCES=b.example, Bob is a direct shadow user and
-- appears in the album share picker; Carol is indirect and does not.

INSERT INTO cluster_group ("id") VALUES
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456701'),
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456702');

INSERT INTO "user" (
  "id", "email", "name", "password", "isAdmin", "shouldChangePassword", "clusterGroupId"
) VALUES
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456711', 'bob@b.example.invalid', 'Bob', NULL, false, false,
   '0a1b2c3d-4e5f-4789-abcd-ef0123456701'),
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456712', 'carol@c.example.invalid', 'Carol', NULL, false, false,
   '0a1b2c3d-4e5f-4789-abcd-ef0123456702');

INSERT INTO fedimmich_shadow_user ("userId", "instance", "handle") VALUES
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456711', 'b.example', 'bob@b.example'),
  ('0a1b2c3d-4e5f-4789-abcd-ef0123456712', 'c.example', 'carol@c.example');
