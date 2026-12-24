# Deploying Fedimmich

This guide is for someone who already runs Immich with Docker Compose and wants to run Fedimmich in its place. It covers the switch, the settings, what another instance must be able to reach, updates, and the way back to stock Immich.

Fedimmich is Immich plus federation: two instances whose admins trust each other can share albums between their users. With no federation settings, Fedimmich behaves as Immich does.

## Before you start

- **Be on the same Immich version as the release.** A release is tagged `v<immich version>-fed.<n>`. To run `v4.0.1-fed.1`, first be on stock Immich `v4.0.1`. Do the Immich upgrade and the switch to the fork as two separate steps.
- **Take a database backup**, and note the time. Immich's own guide covers this: <https://docs.immich.app/administration/backup-and-restore>. Once another instance has shared something with yours, this backup is the only way back.
- The image is built for `linux/amd64` and `linux/arm64`, so a Raspberry Pi works.

## The rule about updates

**Never run an Immich version newer than the one your Fedimmich release is built on.** A newer Immich changes the database in ways the fork has not been rebased onto, and there is no supported way back down.

In practice:

- Pin both image tags to exact versions. Do not use `release` or `v4`.
- Turn off anything that updates images by itself (Watchtower, Renovate auto-merge, a nightly `docker compose pull`).
- Update only when a new Fedimmich release exists, and move the server and machine-learning tags together to the versions that release names.
- The mobile apps and the stock machine-learning image are unchanged, and the server still reports the Immich version it is built on. If the mobile app later warns that the server is out of date, that is expected. Wait for a fork release.

## Choose the instance name

The name is the host that other instances use to reach yours over HTTPS: the public host name, with a port only if it is not 443, such as `photos.example.com`. Other instances store it against every album and user they see from you, and requests are signed against it, so it cannot change once another instance has seen it. Choose a host name you expect to keep.

Set it from the first start, in `.env`:

```sh
FEDIMMICH_INSTANCE_NAME=photos.example.com
```

With a name and no trusted instances, the federation code runs but has no one to talk to: your instance makes its key and publishes it, refuses every federation request, and fetches nothing. That is the state to run in for a few days before trusting anyone.

## Switch the image

In `docker-compose.yml`, change only the `immich-server` image. Machine learning, Postgres and Valkey stay as they are.

```yaml
services:
  immich-server:
    image: ghcr.io/marchese29/fedimmich-server:v4.0.1-fed.1

  immich-machine-learning:
    image: ghcr.io/immich-app/immich-machine-learning:v4.0.1
```

Then:

```sh
docker compose pull
docker compose up -d
docker compose logs -f immich-server
```

On first start the fork adds its own tables, all named `fedimmich_*`, one function in a schema named `fedimmich`, and one trigger on eight of Immich's tables. It changes no Immich table or column, and it keeps its own migration list apart from Immich's.

It also creates a cache directory, by default `fedimmich-remote-content-cache` inside your upload location, and checks that the file system there supports hard links. If the check fails, the server stops at startup and the log says why. See `FEDIMMICH_REMOTE_CONTENT_CACHE_DIR` below.

Check that it is up:

```sh
curl https://photos.example.com/.well-known/fedimmich
```

The answer is a small JSON document holding the name, a public key and an API version. A 404 means the name is not set or the path does not reach the server.

**Run it this way for a few days before trusting another instance.** Check that the web app, the mobile apps, uploads and background jobs behave as they did.

## Settings

All settings are environment variables on `immich-server` (the `.env` file in a standard Compose setup). A setting that is not valid stops the server at startup with a message.

| Variable | Default | Meaning |
| --- | --- | --- |
| `FEDIMMICH_INSTANCE_NAME` | not set | The name other instances know this one by. See "Choose the instance name". With no name, every federation path answers 404 and the server behaves as stock Immich. **Permanent once another instance has seen it.** |
| `FEDIMMICH_TRUSTED_INSTANCES` | empty | Comma-separated instance names this instance trusts, such as `photos.friend.example,pics.other.example`. |
| `FEDIMMICH_REMOTE_CONTENT_CACHE_DIR` | `<upload location>/fedimmich-remote-content-cache` | Absolute path, inside the container, for cached copies of other instances' photos and videos. Must support hard links. Must not be inside Immich's `library`, `upload`, `thumbs` or `encoded-video` folders. |
| `FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB` | `10` | Size the cache is trimmed back to. |

Two more exist for testing only. Leave them unset: `FEDIMMICH_ALLOW_HTTP` and `FEDIMMICH_FAKE_PEER_DIR`.

The cache holds only copies. Everything in it can be fetched again, so it does not need to be backed up. If your upload location is backed up as a whole, you may want to exclude this folder or point the setting at a different volume.

## Connecting to another instance

### 1. Make the federation paths reachable

Another instance must be able to reach these two paths on `https://<instance name>`, with a certificate that a normal client accepts:

| Path | Purpose |
| --- | --- |
| `/.well-known/fedimmich` | This instance's name and public key. Public by design. |
| `/api/federation/v1/` and everything under it | The federation API. Every request must be signed by an instance on your trusted list. Anything else is refused. |

If your Immich is already reachable from the internet at that host name, there is nothing to open. If it sits behind a VPN, a login proxy (Authelia, Authentik forward auth, Cloudflare Access) or an IP allow-list, let these two paths through it and nothing else.

Three things that break signed requests:

- **A proxy that changes the path or the body.** Pass both through untouched.
- **Bot protection or challenge pages** on these paths. The caller is a server and cannot answer a challenge.
- **A clock that is wrong.** Requests are refused if the two clocks differ by more than 60 seconds. Run NTP.

Your server must also be able to make outbound HTTPS requests to each trusted instance.

Repeat the `curl` check above from a machine outside your network. An unsigned request to `/api/federation/v1/hello` should answer 401 with the code `bad_signature`; a login page or a challenge there means something in front of the server is in the way.

### 2. Trust another instance

Trust is mutual and is set by the two admins. Each adds the other's instance name:

```sh
FEDIMMICH_TRUSTED_INSTANCES=photos.friend.example
```

Restart both. Then, logged in to your own instance as an admin, open:

```
https://photos.example.com/api/admin/fedimmich/hello/photos.friend.example
```

Your server calls theirs with a signed request and shows the answer. An error names the cause: the other instance could not be reached, it does not list yours, or the signature was refused (check the clocks and the proxy).

After that, users on either instance can add the other instance's users to an album from the normal share dialog.

## Going back to stock Immich

Which way back you have depends on whether federation has been used.

### Before anything has been shared

This covers the trial period: a name set and no trusted instances, or a trusted instance with nothing yet shared in either direction.

1. Put the stock image back, at the **same** Immich version:

   ```yaml
   image: ghcr.io/immich-app/immich-server:v4.0.1
   ```

2. `docker compose up -d`

Stock Immich starts on the database as it is. The fork's tables and trigger are left behind and Immich ignores them. Photos and albums added while on the fork are kept.

To remove what the fork added as well, stop the server, run the SQL below, and start the stock image:

```sh
docker compose stop immich-server
docker exec -i immich_postgres psql --username=postgres --dbname=immich < remove-fedimmich.sql
docker compose up -d
```

`remove-fedimmich.sql`:

```sql
BEGIN;
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "user";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "asset";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "asset_exif";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "asset_file";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "asset_edit";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "album";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "album_user";
DROP TRIGGER IF EXISTS "fedimmich_peer_sync_notify" ON "album_asset";
DROP FUNCTION IF EXISTS fedimmich.notify_peer_sync();
DROP SCHEMA IF EXISTS fedimmich;
DROP TABLE IF EXISTS
  "fedimmich_album_inviter",
  "fedimmich_remote_activity",
  "fedimmich_remote_asset",
  "fedimmich_remote_album",
  "fedimmich_peer_cursor",
  "fedimmich_peer_key",
  "fedimmich_instance_key",
  "fedimmich_shadow_user",
  "fedimmich_remote_content_cache",
  "fedimmich_migrations",
  "fedimmich_migrations_lock";
COMMIT;
```

Then delete the cache folder (`fedimmich-remote-content-cache` in your upload location).

Use your own database user and name if you changed `DB_USERNAME` or `DB_DATABASE_NAME`. This list matches `v4.0.1-fed.1`; a later release that adds tables will update it.

Both routes were tested with `v4.0.1-fed.1` on arm64: stock `v4.0.1` on a new database, then the fork with photos and albums added, then stock again with and without the cleanup. Stock Immich started each time, reported no schema drift, and kept everything added on the fork. The fork also starts again after the cleanup and re-creates its tables.

### After federation has been used

Once your instance has received anything from another one, Immich's own tables hold rows that only the fork understands: users and albums that live on the other instance. Stock Immich would show them as broken local data, and the cleanup above does not remove them.

The way back is to restore the database backup you took before switching, then start the stock image. You lose every database change since that backup. Photo files uploaded since then stay on disk but are no longer known to Immich and must be uploaded again.

Tell the admins of instances that trust yours, so they can take your name off their list.
