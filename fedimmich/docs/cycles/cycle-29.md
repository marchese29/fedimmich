# Cycle 29

Scope in [roadmap.md](../roadmap.md), epic 6 tasks 2 and 5.

## 29a: home side (2026-12-15)

- **Removals are `POST .../remove`, not `DELETE`.** The request names
  assets and members by instance and ID in a body, and RFC 9110 gives a
  `DELETE` body no meaning, so a proxy may drop it.
- **Asset removal answers 204, with no result per asset.** The member
  side runs `AlbumService.removeAssets` on its own copy once the home
  accepts, so a photo only the copy holds goes too.
- **For cycle 30:** moving your own photo to the locked folder takes it
  out of every album through `albumRepository.removeAssetsFromAll`, not
  through `AlbumService`, so routing there would not see it.

## 29b: member side

- **Member changes skip `super`.** `removeUser` and `updateUser` change
  the copy through `albumUserRepository`: if a pull removed the member
  from the copy first, `super` answers 400 although the write succeeded.
- **Leaving cannot run over HTTP in the medium test.** The instance calls
  itself, so "Bob of this instance" resolves to the local Bob at the
  home, while the real album holds the shadow Bob. The home half is
  covered in 29a and the whole path in the e2e.
