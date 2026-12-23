# Cycle 36

Scope in [roadmap.md](../roadmap.md), cycle 36.

## 36: CI and releases

- **A release is a tag, `v<version in package.json>-fed.<n>`.** Any
  other tag fails before a build. The image is
  `ghcr.io/marchese29/fedimmich-server:<tag>`, one name for amd64 and
  arm64.
- **The release workflow had not run when this cycle merged.** It cannot
  run before the first tag. The arm64 build, the push and the GitHub
  release are untested until then, and the package may need to be set
  to public after the first push.
- **`FEDIMMICH_E2E_IMAGE` makes the three-instance setup use an image
  that is already built.** With it set, the setup does not build and
  does not take the stack down. Unset, a local run is as before.
- **The three-instance job takes about 21 minutes** on a pull request,
  with no build cache.
- **The image workflow runs no mise task.** The first task would install
  every tool in the root `mise.toml`. It installs node and pnpm through
  mise and calls `pnpm` and `vitest` directly.
