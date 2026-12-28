# Testing

The test lanes, what each one can and cannot see, and how to add a test.

Three vitest projects, plus an end-to-end lane that needs a running server and a browser lane.

| lane                  | command                       | runs in                                        |
| --------------------- | ----------------------------- | ---------------------------------------------- |
| vitest `workers`      | `bun run test:workers`        | workerd, via `@cloudflare/vitest-pool-workers` |
| vitest `node`         | `bun run test:node`           | Node, for oracles workerd cannot host          |
| both, merged coverage | `bun run test`                | one invocation; this is the commit gate        |
| e2e                   | `bun run test:e2e`            | needs a running server                         |
| browser               | `bun run test:browser:drupal` | Playwright, against a `wrangler dev` it starts |

The e2e lane talks to real servers, not mocks: Keycloak for single sign-on, Gitea, Forgejo and
GitLab for git, GreenMail for SMTP, Redis and a syslog collector for the TCP tier, and Postgres and
MySQL as external databases. `docker/compose.yml` carries all of them pinned by digest, with GitLab
behind `--profile heavy`, and `tests/e2e/README.md` has the commands.

`bun run test` runs the two vitest projects in one invocation. The other lanes are separate commands,
and the flowchart shows what each one runs in.

```mermaid
flowchart TD
    A["bun run test"] --> B["workers project, in workerd"]
    A --> C["node project, in Node"]
    B --> D["merged lcov, bun run test:coverage"]
    C --> D
    E["bun run test:e2e"] --> F["servers from docker/compose.yml"]
    G["bun run test:browser:drupal"] --> H["Playwright specs in tests/e2e/browser"]
```

The PHP suites in the sibling repositories (`drupflare`, `rom`) are the authority on their own modules,
and this repository does not run them.

## Three Vitest Projects

`workers` is the default lane and where most of the subject lives. `node` exists because workerd
cannot host two things the suite needs:

- `node:child_process` is not implemented. A probe calling `execFileSync('php', ...)` fails with
  "The child_process.execFileSync method is not implemented", so any suite whose oracle is a real
  PHP process cannot run in the workers project at all.
- `node:sqlite` is not available under workerd, and `tests/node/dump/migrate.spec.ts` needs it to diff
  a replayed database against its source.

Without that second project a PHP-oracle suite has to either transliterate the PHP and test the
copy, or stay outside vitest. `tests/node/interp/mb-fix-iconv.spec.ts` is the first occupant: it recovers
two platform controls that had to be dropped when `mb-fix` moved into workerd, and it skips when no
`php` is on PATH.

`e2e` is the third and is excluded from `bun run test`: it needs a running worker and, for most of
its specs, a running server to talk to. It skips when nothing is reachable and fails when `CI` is
set, so a lane that quietly stopped running is distinguishable from one that passed.

Coverage from the two gate projects is merged into one lcov by `bun run test:coverage`; Codecov gets
a `coverage` flag for the merged report and `workers` / `node` flags for per-lane test results, all
with `carryforward: true`.

## The Integration Lane

Specs under `tests/integration/` use `ctx.storage.sql`, `transactionSync()`, `setAlarm()` and
`caches.default`. A mock of any of those would be testing the mock, and `runInDurableObject` from
`cloudflare:test` gives the real thing without a manually started server.

## Testing Inside workerd

Every one of these has already produced a defect that a Node-hosted mock passed:

- `ctx.storage.sql` is synchronous only from inside a Durable Object.
- `transactionSync()` has no Node equivalent; `BEGIN` as SQL is refused outright.
- The host caps a statement at 100 bound parameters; local PDO allows 32,766. That gap hid a live
  cache-write defect behind a green suite.
- Neither clock advances across a synchronous `php._run()`, so a duration taken by subtracting two
  readings either side of one is 0. A `Date.now()` delta that spans I/O is usable, because the
  clock updates on I/O completion.

## Coverage

Coverage uses `provider: 'istanbul'`, not `v8`. The v8 provider reads coverage off the Node
inspector and these tests run inside workerd's isolate, so it instruments every statement and
attributes none of them while the suite passes. istanbul instruments at transform time, so it
travels into the isolate with the code.

The sibling repos split on the same axis: `earth-app/cloud` and `js/edgeport` are workerd and use
istanbul; `earth-app/crust` and `earth-app/sky` are happy-dom and use v8.

Thresholds sit just under the current measured figure and are ratcheted upward as coverage lands.

## Rules for a New Test

Assert on behaviour or a counter, never on timing, except where timing is the claim. Name which
cache bins were emptied for every render figure. An absolute CPU number comes only from a deployed
worker; nothing in `tests/` can produce one. [Measurement Classes](../architecture/measurement-classes.md) is the full rule: which
instrument may produce which class of number, and which class is banned outright.
