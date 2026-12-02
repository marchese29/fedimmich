# Cycle 12

Scope in [roadmap.md](../roadmap.md), under Phase 2 cycles.

## Three-instance test setup (2026-12-02)

Done. Epic 0.

- `e2e/docker-compose.fedimmich.yml` runs three instances of the
  production image, each with its own Postgres and Redis (9
  containers, project `fedimmich-e2e`):

  | Instance | Name | Host port | Trusts |
  |---|---|---|---|
  | A | `a.example:2283` | 2291 | B, C |
  | B | `b.example:2283` | 2292 | A |
  | C | `c.example:2283` | 2293 | A |

- From `e2e/`:
  `pnpm exec vitest --run --config vitest.fedimmich.config.ts`. It
  starts the stack and removes it afterwards, unless A already answers
  on 2291; then it uses the running stack and leaves it up.
- `seed(instance)` in `e2e/src/fedimmich/instances.ts` signs up the
  admin and creates one user (Dan on A, Bob on B, Carol on C), or logs
  in if they exist.
- The first spec has A and B call each other through the admin hello
  trigger, and checks the refusals: B to C, unsigned, and not an admin.

Check passed on the Pi: the first image build took 7½ minutes. A run
that starts the stack takes about 2 minutes; against a running stack,
a few seconds.

Things to know:

- **Healthy is not ready.** For about 30 s after the healthcheck
  passes, each server imports geodata, and requests are slow enough to
  time out. Setup waits for "Immich Microservices is running" in each
  server's log.
- **Stop the dev stack first.** The stack uses about 6 GiB of the Pi's
  8.
- **Databases are not reset between specs.** Each `up` starts empty.
