# Technical Report: Drupal and WordPress on Cloudflare Workers

Drupal 11.4.14 and WordPress 7.1.4 run on Cloudflare Workers, with PHP 8.5 executing as WebAssembly inside a Durable Object and that object's own SQLite as the database. Joomla 6.2.0 is off by default and has local runs only. This document is the engineering reference for the system: how it is put together, which platform limits shape it, what each operation costs, which classes of defect it has produced, and what remains open.

Every figure carries its instrument, its environment (deployed paid, deployed free, local workerd, Node, or model), and its n and spread where one exists. A local wall clock and a deployed `cpuTime` reading are not interchangeable, and the [Measurement Rules](#measurement-rules) say why. Claude (Anthropic) wrote this report while doing the work it records, as the README states. Claims tagged `measured` came off an instrument, `derived` is arithmetic over measured inputs, `inferred` is a reading of code or a model, and `unmeasured` has no reading yet.

## Contents

1. [Executive Summary](#executive-summary)
2. [Architecture](#architecture)
3. [Platform Constraints](#platform-constraints)
4. [Measured Costs](#measured-costs)
5. [Free Plan and VPS Comparison](#free-plan-and-vps-comparison)
6. [Replica Pools](#replica-pools)
7. [The Interpreter Build](#the-interpreter-build)
8. [Real Workloads](#real-workloads)
9. [Defect Classes](#defect-classes)
10. [Measurement Rules](#measurement-rules)
11. [Repository Layout](#repository-layout)
12. [Verifying the Tree](#verifying-the-tree)
13. [Design Records](#design-records)
14. [Open Items](#open-items)

## Executive Summary

The bundle ships PHP 8.5 with every extension Drupal requires, as a raw `CompiledWasm` import that the platform compiles before upload, so startup decompresses nothing and generates no code at run time. The tables below give the measured claims, strongest first, each with the instrument and what bounds it. The section column names where the evidence sits.

### Cost and Startup

| claim                                                         | figure                                                             | instrument and environment                                          | bound or open item                                                               | section                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A signed-in repeat view paints in 0.2 s                       | 222 ms median first contentful paint (n=10)                        | Chromium against a deployed paid site, stock Drupal, 2026-12-26     | one run on a nearly empty site                                                   | [First Paint](#first-paint)                             |
| A first view paints in under 0.7 s                            | 440 ms anonymous render (n=5), 608 ms signed in (n=10)             | same run                                                            | DNS-stalled samples left out; the first request after setup took 5.9 s (n=1)     | [First Paint](#first-paint)                             |
| The bundle uses a quarter of the size limit                   | 17,003,366 of 67,108,864 bytes uncompressed (25.3%)                | `bun run release:check`, 2026-09-29                                 | moves whenever `src/` does; run the command                                      | [Headline Measurements](#headline-measurements)         |
| Isolate startup is small and not billed                       | 5 ms median of a 1,000 ms budget (n=4); 0-1 ms billed to a request | Cloudflare `Worker Startup Time`; edge `cpuTime` on 3 cold isolates | none                                                                             | [Worker Startup](#worker-startup)                       |
| A resident object never boots again                           | 0 ms cold boot over 71 consecutive alarms                          | deployed                                                            | an 8 s alarm re-arm keeps one incarnation                                        | [Boot](#boot)                                           |
| Cold boot costs about 1.3 s                                   | 1,264 ms (n=4, 1,113-1,343), heap image off                        | edge `cpuTime`, deployed                                            | the share of requests that meet a cold boot is unmeasured (`coldOfTraffic`)      | [Boot](#boot)                                           |
| A restore from a stored heap image is slower than a cold boot | 1,912 ms (n=5, 1,561-2,020), so a restore adds about 648 ms        | edge `cpuTime`, two deployed arms                                   | the producer is off by default                                                   | [Boot](#boot)                                           |
| An uncached render costs about 2.1 s of CPU                   | 2,127 ms (n=10, 1,982-2,579), both cache bins emptied              | edge `cpuTime`, deployed paid                                       | worst case; a warm render reassembles from cache bins                            | [Headline Measurements](#headline-measurements)         |
| A warm authenticated render is cheap                          | 208 ms p50 on `/` (n=20, p95 229 ms), client round trip included   | client clock, deployed, both levers on                              | the render path only, not the median; a compiled-plan hit answers at 0 ms (n=57) | [Authenticated Render Path](#authenticated-render-path) |
| Wasm costs a fixed factor against native                      | 3.57x warm, 3.94x cold                                             | local, one machine, ratio only                                      | not an edge figure; a warm-kernel ratio does not divide an edge render           | [Wasm Penalty](#wasm-penalty)                           |

### Free Plan Claims

| claim                                 | figure                                                                           | instrument and environment | bound or open item                                    | section                                   |
| ------------------------------------- | -------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------- | ----------------------------------------- |
| Serving is bound by Worker requests   | 3.0M visits/month, saturated at 1.00x                                            | model over measured meters | a cache hit still costs one Worker request            | [Free Plan Ceilings](#free-plan-ceilings) |
| Regeneration is bound by rows written | 50,916 renders/day at the shipping default; 10,866 with `MEMORY_CACHE_BINS=none` | model over measured meters | same on the alarm chain and the fill window           | [Cache-Bin Census](#cache-bin-census)     |
| Duration does not bind                | a steady-state fill is 209-308 ms wall (n=9); duration allows 329,748 fills/day  | deployed object            | `x-worker-ms` agrees with billed `activeTime` to 2-6% | [Duration](#duration)                     |

### Against a VPS

| claim                                          | figure                                    | instrument and environment            | bound or open item                                                             | section                                                                     |
| ---------------------------------------------- | ----------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| An anonymous cached page beats the VPS         | 2 ms p50 and 4 ms p95, against 3 and 49   | `docker/vps.yml`, same machine, local | local, one workerd                                                             | [VPS Arm](#vps-arm)                                                         |
| A converged authenticated page beats the VPS   | 5-6 ms against 11-71 ms across four paths | same rig, local                       | one session, converged at request 4                                            | [Authenticated Convergence](#authenticated-convergence)                     |
| A tag-invalidated re-render is 1.21x the VPS   | 30 ms against 24 ms (n=25)                | server clocks, same machine           | the spread across runs (1.21x to 1.36x) is the resolution, not the measurement | [Tag-Invalidated and Cache-Hit Pages](#tag-invalidated-and-cache-hit-pages) |
| A re-render from a dynamic page cache hit wins | 22 ms against 24 ms                       | same rig                              | the shape a save leaves on every page it did not invalidate                    | [Tag-Invalidated and Cache-Hit Pages](#tag-invalidated-and-cache-hit-pages) |

### Replicas

| claim                                    | figure                                                                   | instrument and environment          | bound or open item                         | section                                               |
| ---------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| Replica lanes scale when driven directly | 1.00 / 1.72 / 3.64 / 7.10 / 15.19x at 1 / 2 / 4 / 8 / 16 lanes           | deployed free, `?lane=N` addressing | states the topology, not routed throughput | [Replica Topology Figures](#replica-topology-figures) |
| Routed throughput scales less            | 4.74x at 16 lanes (16 clients); 4.54x with 64 clients                    | deployed, through the front worker  | p50 latency falls 16.4x and 24.8x          | [Replica Scaling](#replica-scaling)                   |
| One object alone serves useful load      | 31 authenticated renders/s (p50 216 ms); 268 cached pages/s (p50 ~20 ms) | deployed paid                       | one Durable Object is one thread           | [Replica Topology Figures](#replica-topology-figures) |

### WordPress

| claim                                                                                           | figure                                                                           | instrument and environment                                | bound or open item                                                                                                                                      | section                                           |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| An uncached front page costs 1.0-2.0 s of CPU                                                   | about 1.0 to 2.0 s; two runs (n=10 and n=5) differ 2x                            | Workers Observability `cpuTime`, student free, 2026-11-18 | cause of the 2x difference unknown                                                                                                                      | [WordPress Measurements](#wordpress-measurements) |
| The translator replays every recorded statement                                                 | 2,372 of 2,372 replay against pinned MySQL; 0 unexplained differences over 1,849 | local replay and differential                             | local only                                                                                                                                              | [WordPress Measurements](#wordpress-measurements) |
| A cached hit costs no object CPU                                                                | 0 ms object CPU; wall median 4 ms (n=9, student free)                            | Observability and `x-worker-ms`                           | paid p50 is 3 to 78 ms by route (n=10)                                                                                                                  | [WordPress Measurements](#wordpress-measurements) |
| Publish-to-fresh meets its bound locally                                                        | local 3.7 to 5.6 s (median 4.5, n=10)                                            | local and paid, 2026-11-22 and 2026-11-23                 | deployed 13.9, 15.3 and 21.1 s on 2026-11-23, median 12.1 s and max 17.4 s on 2026-11-30 (the later soak), against an 8 s project bound that is not met | [WordPress Measurements](#wordpress-measurements) |
| WordPress cold boot, share meeting one, wasm penalty, VPS comparison and joules have no reading | not yet read                                                                     | no instrument has run on WordPress                        | open                                                                                                                                                    | [Open Items](#open-items)                         |

WordPress rows are comparable to Drupal rows only when the instrument and plan match. The WordPress render rows are one-run readings, and a WordPress interpreter is dropped after every render, so no warm render exists to set beside Drupal's.

### Status

| item                                           | state                                                                              | source                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Keel paging and the unified interpreter        | on by default; a part set explicitly keeps its value                               | `KEEL_DEFAULTS` in `src/do/keel-switch.ts`           |
| durabledb packed storage and the capsule store | on by default; `DURABLEDB_FRAGMENT=0` is the kill switch                           | `DURABLEDB_DEFAULTS` in `src/do/durabledb-switch.ts` |
| Corpus certification                           | daily rotation under a row budget                                                  | [Real Workloads](#real-workloads)                    |
| WordPress                                      | runs in a Durable Object; 1 of 14 corpus codebases verified locally, none deployed | [Real Workloads](#real-workloads)                    |
| Joomla                                         | off by default (`CMS=joomla`); local runs only                                     | [Real Workloads](#real-workloads)                    |

## Architecture

### PHP Runs Inside the Durable Object

`ctx.storage.sql.exec()` is synchronous because `ctx` exists inside the Durable Object class. From a Worker isolate holding a `DurableObjectStub`, every call is `await stub.fetch()` or an async RPC method. Workers has no synchronous cross-isolate call, and PHP's database calls are blocking.

| shape                  | database access   | bundle consequence                         | concurrency                    |
| ---------------------- | ----------------- | ------------------------------------------ | ------------------------------ |
| **PHP inside the DO**  | sync `exec()`     | no Asyncify; the bundle fits               | one request at a time per site |
| PHP in Worker isolates | every query async | JSPI or Asyncify on all queries per render | horizontal                     |

PHP runs inside the object. The database, the alarm that drives regeneration, and per-site serialization all live there too. A site is serialized: one request at a time. A stored-page serve is ~22 ms of wall clock and a full render is ~2.4 s, so the FIFO gate is a real throughput ceiling, and per-site sharding is a design requirement.

### The Front Worker

`src/site.ts` runs no PHP. It owns the tier above the object: `caches.default`, the generation pointer, the deny filter, the body guard, the auth budget, and the route classification that `src/site/routes.ts` defines.

A `caches.default` hit costs no Durable Object request and no Durable Object wall clock, two separately billed budgets the architecture otherwise spends on every page view. It also takes hit traffic off the object's single-threaded gate. It is the only layer that scales across colos; DO storage is one location.

The route set is split into `PUBLIC_ROUTES`, `OWNER_ROUTES` and `DIAGNOSTIC_ROUTES` in `src/site/routes.ts`. A route absent from the union is rewritten to `/serve`, so an unlisted route renders as a Drupal page rather than 404ing. `/__*` paths are Durable Object routes and are refused from outside by construction, so any redirect target a browser must reach needs a public route of its own.

### Cache Tiers

`src/ops/cache/tiers.ts` is the single list of values `x-cfw-cache` may carry. `CACHE_TIERS` holds 14: `HIT`, `MISS`, `RENDER`, `ASSEMBLED`, `VERIFY`, `EDGE`, `MEM`, `KV`, `PLAN`, `DENY`, `STALE`, `AGED`, `REFUSED`, `ERROR`. `pageResponse()` in `src/do/serve.ts` takes the tier and sets the header, so a hand-built header set is the way a response loses `x-cfw-generation`.

Four tiers hold anonymous pages, and every one refuses authenticated content on the write side. `fillOne()` in `src/do/fill.ts` refuses a cookie-rendered page. `putPage()` in `src/site/edge/cache.ts` refuses an authenticated request or a `Set-Cookie` response. The KV tier answers `skipped:authenticated`. The R2 drain refuses any path whose `cfw_page` row is absent or not 200.

Both page tiers cost one Worker request each, because the Worker has to run to consult them. No page is served off-Worker today. The canonical `wrangler.jsonc` declares no R2 binding, and no page-serving bucket is fronted by a custom domain.

### The Fill Chain

A render happens off the request path. A MISS queues the path in `cfw_fill_queue`, the alarm renders it in batches, and `fillOne()` upserts the result into `cfw_page`. The queue is capped at 500 (`FILL_QUEUE_MAX` in `src/do/limits.ts`), since an anonymous visitor asking for distinct paths otherwise grows it forever at ~12 rows each.

`FILL_BATCH_SIZE`, `FILL_BATCH_WALL_MS`, `RENDER_BUDGET_MS`, `HTTP_DRAIN_LIMIT`, `MIRROR_LIMIT`, `LAZY_FS_BUDGET_BYTES` and `PREFILL` are read on this chain, which never passes through `handle()`. `adoptSettings()` overlays the KV-resolved values in both `handle()` and `alarm()` for that reason.

A cold URL costs its first visitor two requests. The alarm mechanism moves the cost, and the table shows where it lands:

| mechanism  | Worker | DO  | rows | peak invocation | fits the 10 ms cap |
| ---------- | ------ | --- | ---- | --------------- | ------------------ |
| alarmRetry | 2      | 3   | 14   | 10 ms           | yes                |
| inlineBoot | 1      | 1   | 13   | 1,398 ms        | no, by 140x        |
| skeleton   | 1      | 1   | 0    | --              | no artifact        |

The cheapest mechanism on every meter is the one the cap refuses. Measured on a deployed free account, a fully cold object answers 503 then 404-from-storage in **3,166 ms of wall clock across two visitor requests**. A path already in `cfw_page` answers on the first at 57-69 ms.

A cold MISS refuses at `!this.php`, not on a budget: raising `RENDER_BUDGET_MS` from 2,000 to 25,000 does not move it. The 2,000 ms figure is the one this measurement used. The current default is 60,000 ms (`inlineBudgetMs` in `src/do/warming.ts`).

### First-Run Migration

A pre-built site is shipped and replayed rather than installed. `assets/drupal-sql/` holds the chunked SQL, and `src/db/dump/migrate.ts` replays it as a JavaScript loop with a cursor in DO storage.

The manifest records **74 chunks / 1,372 rows / 1,668 statements**. It moves with the packed database, so read `assets/drupal-sql/manifest.json` rather than this line.

| figure                                                    | method         | environment | n and spread                    | date      |
| --------------------------------------------------------- | -------------- | ----------- | ------------------------------- | --------- |
| 79 of 79 chunks migrated, max 3 ms edge cpuTime per chunk | live migration | not stated  | 79 chunks; 0 over the 10 ms cap | not dated |
| 3,467 ms for the same work                                | one invocation | not stated  | one invocation                  | not dated |

**Divisibility, not speed, is what made it fit.** A JavaScript loop can be split at any statement where a synchronous `php._run()` cannot. There is also a smaller unit than a row: SQLite builds a value across statements with `col = col || ?`, which is how three 520 KB rows became divisible.

A half-migrated site refuses to serve.

**The pack's router has to match the packed driver, or every new site rebuilds it.** Measured 2026-09-25: with the packed router four routes short of the driver's six, reconciliation rebuilt the router in PHP on each fresh site's first cold alarm. That invocation was reset for the isolate's memory with the first visitor waiting, 8 of 8 throwaways. Rebuilding the pack database against the current driver took two more to 0 resets across six cold visits. `tests/node/pack/driver-pack.spec.ts` compares the packed router with the driver's routes and permissions.

#### Superseded in First-Run Migration

| belief                                             | measurement that replaced it                                                       | mechanism now accepted                      | date      |
| -------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------- | --------- |
| The 1,669 statements and 75 chunks in the manifest | `assets/drupal-sql/manifest.json` holds 74 chunks, 1,372 rows and 1,668 statements | the manifest moves with the packed database | not dated |

### The Database Driver

`cfw_do_sqlite` (sibling repo `rom`) is a Drupal 11 driver over `ctx.storage.sql`. It extends `Drupal\sqlite\Driver\Database\sqlite`, calls the grandparent `Connection::__construct()` directly so it never touches PDO, and returns a synthetic `['main' => 'main']` from `getAttachedDatabases()` so the inherited `Schema::findTables()` works while the destructor's prune loop stays empty.

The query builders, the condition compiler, the type map and the table-rebuild dance are inherited unchanged. `Upsert` is the one override, because the host caps a statement at 100 bound parameters and core's sqlite `Upsert` emits one multi-row statement.

**Transactions are buffered and replayed.** `BEGIN` as SQL is refused outright, and `ctx.storage.transactionSync(cb)` is callback-scoped and driven from JS, so the two APIs do not compose:

```text
startTransaction()   -> open a buffer
  write              -> append to the buffer, return no rows and no row count
  read, clean table  -> straight to the host
  read, dirty table  -> replay the buffer + the read in one transactionSync,
                        capture the rows, roll the whole thing back
  savepoint          -> record the buffer length
  rollback to it     -> truncate the buffer to that length
rollBack()           -> discard the buffer; this cannot fail
commit()             -> replay the buffer in one transactionSync
```

A read is clean when none of the tables it references has a buffered write. `SqlAnalyzer` over-approximates in every uncertain direction: an unclassifiable statement, an unpinnable write target or a `RENAME` marks everything dirty. A false positive costs one expensive read; a false negative returns wrong data silently. DDL additionally dirties a pseudo-table `sqlite_master`, so `tableExists()`, `findTables()` and `PRAGMA table_info()` resolve through the replay rather than reading stale schema.

The replay is O(W x R) in statement count. A warm node save through Drupal's entity API opens 10 transactions, 9 of them speculative, and executes **54 replayed statements of 59 total**. A first save on a fresh kernel is 18 / 137 / 152. Buffers are small (5.4 statements per transaction), so the number to watch is statements per transaction rather than transactions.

Four functions core registers through `PDO::sqliteCreateFunction()` are rewritten to builtins: `GREATEST` to `max`, `LEAST` to `min`, `RAND` to `random`, `IF` to `iif`. `MD5()`, `SUBSTRING_INDEX()` and `REGEXP` have no builtin equivalent and fail loudly. `NOCASE_UTF8` becomes builtin `NOCASE`, which is ASCII-only. `LENGTH()` changes meaning: core overrides it with PHP's `strlen()`, so it counts bytes, while SQLite's builtin counts characters on TEXT.

`LIKE BINARY` is translated rather than refused. `Condition::compile()` emits `field OPERATOR prefix placeholder postfix`, so a marker in the operator's `prefix` identifies which bound argument is the pattern. `translateLikeBinary()` rewrites it with `likeToGlob()` and strips the marker. Core's `ESCAPE '\'` postfix is dropped, because builtin `GLOB` refuses a third argument. 9,000 differential cases agree with core's own `sqlFunctionLikeBinary()`. All of them use patterns of at most 5 characters. The 50-byte refusal is what protects a `CONTAINS` filter over that length.

**Wide integers are read exactly by re-execution, without a parser.** `ctx.storage.sql` hands INTEGERs back as JS doubles, so the read is lossy above 2^53 while the storage is not. `src/db/wide-integers.ts` re-runs the original statement wrapped as a subquery with the result rows' own output column names cast to TEXT. `SELECT *`, aliases, JOINs, aggregates, `UNION` and bound parameters are covered by construction. It triggers on detection, so a site storing no wide integers pays nothing. `WITH`, `PRAGMA` and non-SELECT are refused.

**An external database is reachable from the object through Hyperdrive.** `DB_BACKEND=hyperdrive` routes the driver's statements to PostgreSQL or MySQL through the park. Verified 2026-09-25 on a paid throwaway: a Durable Object ran `SELECT 1` through a Hyperdrive configuration backed by a Workers VPC service and a Cloudflare Tunnel, in 6-9 ms of query time. `docs/operating/external-database/index.md` has the TLS and permission requirements that surfaced.

### The PHP Filesystem

The Drupal tree is mounted lazily from the shared ASSETS binding, and a file is inflated only when PHP opens it. **Zero rows of file content reach the site's SQLite**: 11,525 nodes and 41,796,908 bytes at a shared fraction of 1.000000, with exactly one file permitted to differ, `settings.php`, which carries the per-site hash salt.

Uploads are different. `public://` and `private://` are backed by the object's own SQL through `src/db/file-store.ts`, so a file written through Drupal's file API survives an eviction.

`CfwFileStreamWrapper::realpath()` returns FALSE, which makes a file-capturing module capture nothing silently. The rule that covers cases like it: a capability is **shimmed, accommodated, or declared**, never silently absent. Declared means a no-op that cannot fatal, logs once per boot, and raises a `hook_requirements()` row.

#### Superseded in The PHP Filesystem

| belief                                                                                                 | measurement that replaced it                                  | mechanism now accepted                                                          | date      |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------- |
| MEMFS keeps an upload only as long as its isolate, while the `file_managed` row describing it survives | a file written through Drupal's file API survives an eviction | `src/db/file-store.ts` backs `public://` and `private://` with the object's SQL | not dated |

### The Interpreter Seam

`src/runtime/php-binary*.ts` holds the seams and arms. `wrangler.jsonc` aliases the exact specifier `./runtime/php-binary.js` to `src/runtime/php-binary-raw.ts`, the shipping seam. That module is PHP 8.5 as a pre-compiled `CompiledWasm` import, with no compression frame. It is the unified build (`scripts/build/unified.ts`): the tuned interpreter with its hot functions cloned behind a mode test. Unpaged, it runs the clones' plain path. The same file backs the paged arm in `elastic-binary.ts`, so the bundle holds one copy. Keel paging is on by default (`KEEL_DEFAULTS` in `src/do/keel-switch.ts`). An extensionless import resolves the default seam instead.

The shipping seam and the gate reach the same interpreter and the same growth policy. `scripts/cdn/restore-artifacts.ts` emits the tuned glue after verifying the pristine download against `cdn-manifest.json`, and `vitest.config.ts` emits the same file when it is missing.

The gate loads the module that ships. `vitest.config.ts` aliases `./runtime/php-binary.js` to `src/runtime/php-binary-raw.ts` (`SHIPPING_SEAM`), because vite does not apply the wrangler alias. The shipping module is a `CompiledWasm` import, so it has no inflate and no request-time codegen. `src/runtime/php-binary-85.ts` remains in the tree as an arm. It still inflates a brotli frame at module scope.

#### Superseded in The Interpreter Seam

| belief                                                                                                                                                                | measurement that replaced it                                                                      | mechanism now accepted                                                                                   | date                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `wrangler.jsonc` aliases the seam to the zstd 8.5 seam, and an extensionless import bundles a binary 710,410 bytes over the ceiling with nothing failing but the size | the alias is `src/runtime/php-binary-raw.ts`; `src/runtime/php-binary-zstd.ts` is not in the tree | the compressed bundle limit was removed on 2026-09-04, so the ceiling no longer exists                   | 2026-09-04 (limit removed)                                                      |
| The gate cannot load the seam, so it aliases the seam's two imports to raw `.wasm` and worker glue, which costs 12,218,393 bytes                                      | the gate resolves the shipping module through `vitest.config.ts`                                  | the shipping module is a pre-compiled `CompiledWasm` import, so the test path needs no alias for codegen | 2026-09-07 (gate loads the shipping module, per the `vitest.config.ts` comment) |

### Modules on the Edge

Composer never runs on the edge, so `assets/driver.json` is what executes. `scripts/gen/driver-assets.ts` packs it directly from the sibling checkouts `../drupflare`, `../rom` and `../stream-http`. It reads an allow-list (`src`, `.info.yml`, `.install`, `.module`, `.services.yml`) rather than walking a checkout wholesale. The machine name comes from the mount, not the directory.

A composer `require` ships nothing: the packed tree is the vendor directory. `drupflare` requires `drupflare/stream-http`, and its `HttpsStreamWrapper` extends the packaged class. The packer mounts `../stream-http/src` at `libraries/drupflare-stream-http/src`, and the PSR-4 root is registered in both autoloader sites: `src/site/php/settings-override.php` and the boot fragment in `src/drupal/php/site.ts`.

`tests/node/pack/driver-pack.spec.ts` asserts the pack matches the modules on disk byte for byte.

`moduleTable()` in `src/ops/module/table.ts` is the contrib census. It has exactly three states:

- **verified**: a gated run enabled the module against a real site and asserted an observable it owns.
- **untested**: nothing has run it.
- **blocked**: a named refusal.

An inference about the runtime is not a support claim. `search_api_solr` sat behind a correct note about its Solarium transport, and the transport was never the blocker. It pulls `maennchen/zipstream-php`, which declares `php-64bit`, so composer's `platform_check.php` aborted every request before Drupal booted, and all 56 other contrib cases failed with it. The blast radius of a dependency constraint is the whole application, and only an install measures it.

The platform check stays on. It costs nothing, because `PHP_INT_SIZE` is 8.

### Outbound Capability

Three tiers: cached, then deferred. The sync tier is absent.

#### HTTP

`cfwFetch` answers from cache, or arms `cfw_http_queue` and defers. `drainHttpQueue()` dispatches in the alarm. `Drupal::httpClient()` reaches it through `Drupal\drupflare\Http\CachedFetchHandler`, a Guzzle handler rather than a `StreamHandler` subclass, because `createStream()` and `lastHeaders` are private. A cache hit gives a real PSR-7 response. A miss arms the queue and rejects with `ConnectException`, because `http_errors` does not raise on 2xx, and a 202 deferral note would be `Json::decode()`d and iterated by callers.

#### TCP

`cfw_tcp_connect()` / `read()` / `write()` / `close()` cannot exist. `Host::call()` is `$reply = $invoke($json)`, and the wasm stack cannot suspend without JSPI, so a `read()` that blocks for bytes that have not arrived has nowhere to block. What ships instead (`src/ops/tcp.ts`) is a declared exchange. PHP names a whole operation, the host runs it in JavaScript between invocations over edgeport, and the answer is read on the next invocation. It shares the HTTP queue, cache and retry budget: a `tcp+redis://` row goes in `cfw_http_queue`, and the drain dispatches on the scheme.

The endpoint is the operator's, never the caller's. `REDIS_URL` and `SYSLOG_URL` carry host, port and credentials, and PHP supplies only the operation. Arbitrary `host:port` behind anything that can call a host function is a port scanner and a protocol-smuggling surface. It is strictly wider than the HTTP tier's SSRF, because it is not confined to HTTP semantics. Both are secrets, and neither may join `KV_OVERRIDABLE`.

#### Redis

The object's own SQLite is the DEFAULT backend. That is a placement decision. A configured external Redis costs nine parked round trips per render, ~9 ms same-region and ~477 ms distant. The deferred tier in this section is what a refused park degrades to, plus `syslog`, which never replies and therefore never wanted a park.

#### Superseded in Outbound Capability

| belief                                                                                                                                     | measurement that replaced it                                                                                                                | mechanism now accepted                                                                                                                                                                                                                                                                          | date      |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| A Redis cache backend cannot be built. A cache get has to answer inside the request, and a deferred exchange always misses the first time. | Against the rig Redis, PHP opens a socket, writes and reads twice, and receives `+OK\|+PONG` over five parks. `drupal/redis` is `verified`. | `ext/cfwpark` freezes the Zend continuation and `longjmp`s out of `pib_run`. `src/ops/park-drive.ts` performs the socket exchange in JavaScript before resuming the same PHP call, so the answer arrives inside the request. The deferred-tier mechanism is closed; the Redis objective is not. | not dated |

#### Mail

**Mail.** `CfwMail` passes `smtp.settings` through `mailEnvFromSite()` (`src/ops/mail/index.ts`), so a site that configured `drupal/smtp` needs no Worker vars. The deployment's own vars win every field they set. The settings are persisted to `cfw_meta`, because the alarm re-resolves the transport and never sees the message.

### Identity

Host-side pre-exchange is one route, not the only one. The park carries the token POST and the userinfo GET, and `src/site/shims/openssl-fix.ts` bridges `openssl_sign`, `openssl_verify` and `openssl_pkey_get_public` over `node:crypto`. So **`drupal/openid_connect` completes a login through its own client**: `tests/integration/park/oidc.spec.ts` drives a real authorization code from the rig Keycloak, and `externalauth` writes `openid_connect.keycloak` into `authmap` against the id_token's `sub`.

`src/ops/oidc.ts` owns discovery, PKCE, state, the token exchange and the signature check. `/oidc` starts and completes the flow. It is the route for a site that wants identity without installing a module, and it sits beside the module path.

- The claims never travel in a URL. The browser carries a single-use ticket, the row is deleted before the claims are returned, and a replay finds nothing. A redirect lands in browser history, in a referrer and in every proxy log on the path, so single-use is the property that matters. A TTL only narrows the window.
- Five refusals: a signature from a key outside the JWKS, a foreign issuer, an audience belonging to another client of the same provider, an expired token, and a nonce from another login. `none` and the HMAC families are refused by omission, and `alg` is taken from the key. Trusting the header is the RS256-to-HS256 confusion attack.
- The authmap key is scoped by ISSUER. A subject is unique within one provider and says nothing across providers.
- `oidc_issuer` lives in `cfw_meta` and the secret is a binding. Neither may join `KV_OVERRIDABLE`: a KV writer who could set the issuer would point the consent screen at a provider they control.

#### Superseded in Identity

| belief                                                                                                                                                                                                  | measurement that replaced it                                                                  | mechanism now accepted                                                                                                 | date      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------- |
| Host-side pre-exchange is the only route to OIDC. `WITH_OPENSSL=0` leaves the interpreter unable to verify an RS256 `id_token`, so a synchronous token fetch would hand PHP a token it could not check. | `tests/integration/park/oidc.spec.ts` drives a real authorization code from the rig Keycloak. | `src/site/shims/openssl-fix.ts` supplies the verification over `node:crypto`, and the park carries the token exchange. | not dated |

### Levers Are Offered Through KV First

Anything offered as a knob is offered through KV before it is offered as a `vars` entry, so an operator can change it without a redeploy. The ladder is KV, then the var, then whatever fallbacks the reader already has. `resolveSettings()` and `KV_OVERRIDABLE` in `src/ops/plan.ts` implement it.

`KV_OVERRIDABLE` is a privilege boundary. KV is operator-writable, so nothing on it may change what is REACHABLE. Every entry's worst case is a slow site. `PW_DIAGNOSTICS` would reach `/sql` and `/restore`, so it, `SITE_ID` and `PLAN` are absent from the list, and a spec asserts they stay absent. `CF_OAUTH_CLIENT_ID` fails the same test and lives in `cfw_meta`. A KV writer who could set it would point the consent screen at an application they control, and the operator would approve it while reading the attacker's name off Cloudflare's own page.

`tests/integration/kv/levers.spec.ts` asserts the seam by name coverage, so an entry with no wiring fails rather than shipping.

### Self-Repair

The health layer has a capped, GC'd health ledger; 12 host tripwires (`HOST_TRIPWIRES` in `src/ops/supervisor.ts`) plus budget pressure and its forward projection; 7 PHP tripwires in the `drupflare` sibling's `TripwireRegistry`; a mandatory boot self-test; and a repair ladder of six rungs (`RUNGS` in `src/ops/repair.ts`): L0 observe, L1 reset, L2 reconstruct, L3 reconfigure, L4 quarantine, L5 rollback. A circuit breaker escalates on repeated failure and decays on a clean interval.

The tripwires run on the alarm and never on the request path. Recording a finding is a row write, and rows written is the meter that binds regeneration, so a per-request pass would spend the budget it exists to watch. A healthy site writes zero rows here.

`RepairLadder::maySafelyRepair()` fails closed: it refuses to act while a transaction is open. Three consecutive findings of the same code at `error` or above quarantine the site, and a different code resets the count. A quarantined site stops writing and stops filling and **keeps serving**, because the failure that matters for a free host is "the site is gone" rather than "the site is wrong". Rollback additionally requires ten consecutive failures and a restore point that exists. Leaving quarantine is an explicit operator act at `/health?clear=1`.

### Hibernation

Cloudflare bills an object that is idle and unable to hibernate, and does not bill one that is idle and eligible. The five disqualifying conditions are transcribed in `src/ops/hibernation.ts`, not paraphrased: no `setTimeout`/`setInterval`, no in-progress awaited `fetch()`, no standard WebSocket, no request still being processed, and no outbound TCP socket or WebSocket.

**A pending alarm is not on that list.** An armed-alarm object accrued 0.177 s over a 60 s pending window, so arming an alarm costs a row and a DO request and buys no residency.

**Firing an alarm under the hibernation threshold warms an object. Arming does not, because the firing resets the idle clock.** The threshold is 10 s, measured: re-armed every 8 s, one incarnation survived 71 consecutive alarms, while at 12, 20, 30 and 45 s the constructor ran again on every probe. The row cost was mostly the meters counting their own writes. An idle tick charges 3 rows, and 2 of them are `flushDailyRows()` and `flushDailyDoRequests()` recording themselves. With `shouldFlushMeters()` (`src/do/meters.ts`) gating those two, a tick charges 1, and **92 sites saturate both meters**.

**`connect()` is on the list**, and `src/ops/mail/index.ts` is the only place in `src/` that opens one. An SMTP send makes the object non-hibernateable for the length of the send, and the drain sends sequentially. `sendViaSmtp()` closes the socket in a `finally`. Plain `fetch()` never keeps an object alive, even while its body streams.

#### Superseded in Hibernation

| belief                         | measurement that replaced it                                                             | mechanism now accepted                                            | date      |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------- |
| 277 sites saturate both meters | 92 sites saturate both meters once `shouldFlushMeters()` gates the self-counting flushes | the meters counted their own writes: a tick charged 3 rows, not 1 | not dated |

## Platform Constraints

### Durable Object SQLite

| limit                          | value                | what it broke                                                                                          |
| ------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------ |
| bound parameters per statement | **100**              | Drupal's cache write path emits 700; fixed by re-batching on placeholder count in an `Upsert` override |
| LIKE/GLOB pattern              | **50 bytes**         | six controllers in one real contrib module trip it                                                     |
| bytes per record               | **2,199,995**        | the chunk sizes in the migration and export loops                                                      |
| statement text                 | **100,000 chars**    | not recorded                                                                                           |
| INTEGER reads                  | lossy above **2^53** | `9007199254740993` reads back `...992`; storage is exact                                               |

Refusals, each measured by running the driver inside the object:

| operation                                                                  | answer                                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `PRAGMA table_info()` / `index_list()` / `index_info()`                    | works                                                                               |
| Schema-qualified `"main".sqlite_master`, quoted and bare index names       | works                                                                               |
| `concat`, `concat_ws`, `pow`, `exp`, `iif`, variadic `max`/`min`, `random` | all present                                                                         |
| `BEGIN` / `SAVEPOINT` / `COMMIT` / `ROLLBACK` as SQL                       | **refused**; use `transactionSync()`                                                |
| `CREATE TEMPORARY TABLE`                                                   | **refused**, `not authorized: SQLITE_AUTH`                                          |
| `sqlite_version()`                                                         | **refused**, `not authorized to use function`                                       |
| `GLOB ... ESCAPE`                                                          | **refused**, wrong number of arguments                                              |
| `sql.exec()` binding a JS BigInt                                           | **refused**; `bindable()` converts to a decimal string and INTEGER affinity applies |

`version()` cannot call `sqlite_version()`, so it establishes a floor by feature probe and reports **3.46.0**, proven by `unhex()`. Drupal 11.4.5 gates installation on 3.45. `concat`, the obvious probe, proves only 3.44 and would have failed the gate. `engineVersionIsFloor()` reports that the number is a floor.

Across events the implicit transaction commits at the end of **each event**, so a `BEGIN` in one request is already committed before a `ROLLBACK` arrives in the next.

**An index is a write multiplier.** Every index on a hot table is another charged row per insert, and rows written binds regeneration. ~60% of a router rebuild is index maintenance. `router_alias` is 96% NULL and charged on all 419 routes every rebuild. `amplification()` and `overheadShare()` in `src/db/write/tally.ts` report charged rows per statement per table, exposed on `/writes`. Read `overheadShare` as an upper bound, since a multi-row statement also charges more rows than statements. A factor of 1.0 on a hot table means there is nothing to win.

`AUTOINCREMENT` costs **2 charged rows against 1** on a deployed A/B, through driver-side speculative replay rather than through indexes. On a real node save that is 1.16x: the mechanism is expensive, and its share of a real write is small.

### workerd

- **Request-time wasm codegen is blocked.** Codegen is permitted at worker startup, which is why the interpreter is instantiated at module scope and why the binary cannot live on the asset layer. No published php-wasm build can load its extensions here, since emscripten's dynamic linker needs runtime codegen. The shipping binary is static, `MAIN_MODULE=0`, with every required extension linked in.
- **`new WebAssembly.Memory({index:"i64"})` is refused**, which is what makes emscripten's `toIndexType` probe degrade to the identity on a wasm64 build.
- **`node:child_process` and `node:fs` do not exist**, which is what forces three vitest projects.
- Uploading the full 48 MB `assets/` tree on deploy fails; stage only what is needed.
- A DO-namespace deploy needs ~60 s propagation before `stub.fetch()` stops returning "Worker not found".

### Memory

The line the design is held to is the documented isolate ceiling of 134,217,728 bytes (128 MiB). It is not the reset point. Measured resets land at about 195 to 204 MiB, and the table below gives each one with its instrument. Linear memory alone reads far lower, and the thresholds in the code are set in linear bytes plus a whole-isolate estimate (see Recycle).

| figure                                                       | value                                                                                                                                                                            | instrument                                                                 | environment                           | n and spread                                                             | date       |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------ | ---------- |
| isolate budget                                               | ~195 MiB; 180-192 MiB held with no interpreter                                                                                                                                   | ramp retaining committed JS buffers until the module scope changed         | paid, deployed                        | 7 ramps; 6 of 7 added only 20-40 MiB beside a freshly booted interpreter | 2026-09-25 |
| kill line                                                    | 203-204 MiB                                                                                                                                                                      | serving readings 196-201 MB; minutes with resets 213-215 MB                | paid, deployed, farmOS                | not stated                                                               | 2026-09-30 |
| wasm memory survival                                         | survived 96, 128, 160 and 192 MiB; reset on the 224 and 256 MiB targets                                                                                                          | wasm memory and byte buffers held in 8 MiB steps in a fresh Durable Object | paid, deployed throwaway              | 6 of 6 objects survived each step to 192 MiB; all 6 reset past 200 MiB   | 2026-10-16 |
| linear memory, fresh isolate                                 | 83.9 MB fresh; 114-118 MB warm                                                                                                                                                   | tail and per-minute `memoryUsageBytes`                                     | paid, deployed, farmOS (160 modules)  | not stated                                                               | 2026-09-30 |
| booted interpreter, whole cost                               | ~165-175 MiB, so the JS side is what runs out                                                                                                                                    | derived from the ramp row above                                            | paid, deployed                        | see the ramp row                                                         | 2026-09-25 |
| whole isolate, booted and idle                               | 97,907,893 bytes with linear 83,886,080; unchanged after migrated and firstrun, which drop the interpreter                                                                       | `isolateBytes` from `/__serve-stats` after each step                       | local workers pool (scratch spec)     | one incarnation                                                          | 2026-09-24 |
| whole isolate after authenticated pages                      | 125,387,248 bytes (93.4% of ceiling); 8.42 MiB under the ceiling, the rest being the resident pack blob (12,001,784), the merged index (1,980,912) and MEMFS at its 4 MiB budget | `isolateBytes` from `/__serve-stats` after each step, one incarnation      | local workers pool (scratch spec)     | one incarnation                                                          | 2026-09-24 |
| serving object, whole isolate                                | 116,835,132 bytes (87.0%); authenticated 131,947,496 bytes (98.3%)                                                                                                               | sum of four terms: `HEAPU8.byteLength` and three others                    | paid, deployed                        | 50 uncached renders moved neither figure                                 | 2026-09-11 |
| control arm, first authenticated render, both drops disabled | linear 136,970,240 bytes; whole isolate 155,137,454 bytes                                                                                                                        | `linear` and whole-isolate readings                                        | workers pool, test limit not enforced | not stated                                                               | 2026-09-24 |
| flush peak, linear (`brk`)                                   | 76.51 to 76.52 MiB (warm, n=4 across runs)                                                                                                                                       | dlmalloc chunk-chain walker, `brk`                                         | local workers pool, stock Drupal      | n=4                                                                      | 2026-11-23 |
| route census, highest linear                                 | 73.3 MiB (Drupal front, drive 2)                                                                                                                                                 | object's own linear reading under `MEMORY_TRACE=1`                         | paid, deployed                        | 18 Drupal and 34 WordPress drives; none refused                          | 2026-11-23 |
| route census, highest meter                                  | 174.0 MiB (Drupal cron)                                                                                                                                                          | platform row meter                                                         | paid, deployed                        | same drives as above                                                     | 2026-11-23 |

The kill line is about 203 to 204 MiB. The measured warm serving plateau reads within 3 to 8 MB of it on a large site.

**Platform meter, December 2026.** The ledger under-reads the platform's own meter. On a paid Panopoly smoke run of 2026-12-25 the meter read 160 to 192 MB through most of the install, 204 to 214 MB before the first kill and 220 to 234 MB at the kills. The worker's ledger read at most 103 MiB in the same minutes. Across 61 non-kill minutes, meter minus physical linear minus JS side had a median of 94 MiB (range 72 to 133), flat over boot count and time. Treat the 203 to 204 MiB line above as a ledger figure, and the 220 to 234 MB band as the platform figure. The governor and the recycle guard read the ledger, so they do not refuse before the platform acts.

Deployed lanes on 2026-12-27 (paid, platform meter, peak per object class): Drupal lane 182.0 MiB, WordPress lane 219.1 MiB, Joomla lane 209.3 MiB. Site objects peaked at 182.7 MiB (Drupal), 192.5 MiB (Joomla before the memory fix) and 144.7 to 157.3 MiB (WordPress). Each lane run's kill count is in the prerender results. The keeper held at 25 to 38 MiB. The next step is to record heap and durabledb cache size at the end of the copy and before the first render, to find what fills the gap.

#### Site Memory Components

The 2026-09-30 farmOS table below is the largest single breakdown on a deployed object. Direct readings come from the tail and the platform's per-minute `memoryUsageBytes`, except where marked.

| component                                                        | size                                    |
| ---------------------------------------------------------------- | --------------------------------------- |
| no interpreter (bundle and object)                               | 16.6 MB                                 |
| linear memory, fresh isolate / warm                              | 83.9 MB / 114-118 MB                    |
| pack blob (per-file compressed, 41.7 MB raw across 11,540 files) | 12.2 MB                                 |
| pack index                                                       | ~2 MB (a constant, not read)            |
| lazy-FS and module-file caches, all resident MEMFS contents      | 4.8-7.6 MB                              |
| SQL bridge strings                                               | 1-17 MB per page, 0.98 MB largest reply |
| the rest (compiled wasm, V8 heap, uncollected garbage)           | ~45-60 MB warm, unattributed            |

Warm serving reads 196-201 MB and the minutes with resets read 213-215 MB, so the kill line is about 203-204 MiB. A fresh isolate that rendered one page at 83.9 MB linear was reset on its next event, so it held at least ~130 MB outside linear memory at that moment (derived). Workers expose no heap statistics. Compiled wasm tiers plus uncollected render garbage is an inference.

#### Fresh Isolate Start

A fresh isolate that rendered one page is reset before anything else happens to it, and each new isolate is reset the same way (the reset spiral). The table reads `durableObjectsPeriodicGroups` grouped by `datetime`, which gives one row per isolate period. Each arm ran on a fresh isolate after a redeploy, with one request 78 s later, so the isolate's first row is its own baseline.

| fresh isolate, farmOS                                           |  over its own baseline |
| --------------------------------------------------------------- | ---------------------: |
| no PHP at all (baseline)                                        | 13-42 MB, by placement |
| an untouched 80 MiB `WebAssembly.Memory`                        |                 +84 MB |
| that memory plus the interpreter instantiated with stub imports |           +1-4 MB more |
| PHP started and the site mounted (`/php`), 80 / 64 MiB start    |       125.2 / 112.3 MB |
| boot and one anonymous render, 80 MiB start                     |         135.5-164.0 MB |
| boot and one anonymous render, 64 MiB start                     |         118.4-119.9 MB |

A deployed memory is charged at its full size whether PHP touches it or not. Instantiating the module adds almost nothing, so compiled code is not charged up front. The Drupal boot adds ~3 MB and a render ~7 MB over `/php`, which puts the SQL bridge, the pack fetch and boot garbage well below what matters. The remaining ~40-55 MB of `/php` is inferred to be code compiled as PHP starts plus the JS objects the startup and mount build. Nothing the platform exposes splits it further. Every arm served one object, so co-tenancy does not explain the spread.

A render on farmOS demands 67-71 MB of linear memory. The shipping binary starts linear memory at 64 MiB (1,024 pages, `INTERPRETER_MEMORY.initial` in `src/do/isolate.ts`). On a fresh farmOS deploy this start moved the lane from 10/13 with dozens of resets to 13/13 with none (see Superseded Explanations).

#### Boot After a Drop

A boot after a drop reuses the dropped interpreter's memory. On the deployed farmOS, the next boot allocated beside a dropped heap that V8 had not collected, and every reset after a drop found the old 93-113 MB heap alive. The tuned binary imports its memory (`withImportedMemory()`, `scripts/measure/initial/memory.ts`). A boot after a drop zeroes and reuses it, so an isolate never holds two heaps. Interleaved speed against the defined-memory binary read 0.984 and 0.995 (A/A 0.998).

The memory keeps the largest size any interpreter reached. `RECYCLE_ABOVE_BYTES` therefore sets the permanent linear size, not the point at which memory is returned.

#### Budget and Resident Memory

Measured on a deployed throwaway worker, 2026-10-16 (v1.0.4). The probe held `WebAssembly.Memory` and byte buffers in a fresh Durable Object per trial and read whether the object survived the next 8 to 15 s. Wasm memory held in 8 MiB steps survived at 96, 128, 160 and 192 MiB on 6 of 6 objects. All 6 reset on the step past 200 MiB (the 224 and 256 MiB targets). Memory nobody wrote to resets at the same place: 192 MiB survived 4 of 4, and 224, 256 and 320 MiB reset 4 of 4. Byte buffers agree (192 survived 4 of 4; 208, 224 and 240 reset 4 of 4). This matches the ~195 MiB budget and the 203 to 204 MiB kill line, and it charges a memory at its full size.

A boot beside a resident interpreter reads as follows. Each interpreter has one memory, as the worker has it: the resident memory is 19 MiB for the pack blob and index, and a second memory starts at 64 MiB and grows to 78.

|          resident | total at the end | trials | result                                                 |
| ----------------: | ---------------: | -----: | ------------------------------------------------------ |
|            76 MiB |          173 MiB |      4 | survived all 4                                         |
|           101 MiB |          198 MiB |      4 | all 4 reset within the 8 s hold                        |
|           121 MiB |          218 MiB |      4 | all 4 reset at the grow                                |
| 121 MiB, no blobs |          199 MiB |      4 | all 4 reset (3 in the hold, 1 on the first allocation) |

A second interpreter booted beside a live one is fatal once the resident one is past roughly 100 MiB. This is what `boot-beside-resident` reports (121 MB of linear memory seen locally). The reuse of a dropped memory in `bootPhp()` keeps the shipping path out of that state. This shows the platform's side only. Nothing in it ran the worker, so it does not show that the shipping worker reaches that state on a deployed object. A fifth arm (121 MiB resident, blobs, a second memory left at 64 MiB, 204 MiB) reset on its first 121 MiB allocation on 4 of 4 objects. No other arm did that. It is left out because the cause is not known.

#### Pack Update Reset

A pack update reset the object on a deployed site on 2026-09-25, and the container rebuild caused it. It reproduced twice on a paid throwaway, both times on a deploy that moved the driver digest. Reconciliation empties `cache_container` and `cache_discovery`. The next fill rebuilds both inside its render and completes (3,615 ms of CPU). The invocation after it (75 ms) is reset with `isolate exceeded its memory limit`, taking a waiting visitor request with it as a 1101 or 500. The same two drops made by hand did not reproduce it (0 of 2). Both thresholds read clear on the readings in this section (linear 107,216,896 bytes, whole-isolate estimate 93.4%), so the rebuild's garbage is what crossed, and the estimate does not see it.

Three changes close it:

- `recycleIfOversized()` reads the whole-isolate threshold that `oversized()` reads.
- A boot that rebuilt the container drops the interpreter at the end of its invocation (`rebuildBoot` in `src/do/recycle.ts`).
- Reconciliation writes the pack's own container when one matches the site's `core.extension` (`drupal-sql/container.json`), so an update needs no rebuild.

Open: the third change is not yet read on a second deployed update.

#### Whole-Isolate Estimate

A deployed object answered 200 with linear memory at 121,176,064 bytes plus the ~18 MB JS-side estimate, about 139 MB against the 134,217,728 byte ceiling, and then recycled on the linear threshold. So a workers-pool ladder past 100% on the estimate does not show that a page resets the object. In the pool, `/admin/modules` read 103.8% and `/node/add/page` read 115.6% after a chain of heavier pages with the drops suppressed. Neither reset on the deploy.

#### Older Binary Breakdown

The figures in this block were measured on the older binary, the one with 96 MiB initial linear memory. They are kept for the mechanism. The peak table above holds the current reading. Measured on a deployed worker on 2026-09-11, reading all four terms together for the first time:

| term                                    |       bytes | how                                      |
| --------------------------------------- | ----------: | ---------------------------------------- |
| linear memory, anonymous serving        | 100,663,296 | `HEAPU8.byteLength`                      |
| linear memory, authenticated plateau    | 113,770,496 | same, after an authenticated render      |
| pack blob, resident for the interpreter |  12,001,784 | `lazyMountBytes().blob`                  |
| MEMFS contents                          |   4,193,165 | `LAZY_FS_BUDGET_BYTES` is 4,194,304      |
| merged pack index                       |   1,980,912 | `heapUsed` either side of a `JSON.parse` |

An ordinary anonymous serving object therefore holds 116,835,132 bytes, 87.0% of the ceiling. An authenticated one holds 131,947,496 bytes, 98.3%, with 2,270,232 bytes spare. Fifty uncached renders move neither figure. Linear memory does not leave its rung, and MEMFS saturates at its budget.

The index is measured by retention rather than file size. 1,324,155 bytes of JSON retain 1,980,912 bytes, so the serialized size under-reads it by a third.

#### Per-Incarnation Peak

Peak demand is per workload, and the isolate is charged per incarnation. `USE_ZEND_ALLOC=0` means PHP returns nothing between requests, so demand inside one incarnation is the sum of what it has done. The growth step rounds every rise up. The table below was measured on one object. Its source records no date.

| step                        | before |  after |
| --------------------------- | -----: | -----: |
| booted and idle             |  96.00 |  96.00 |
| migrated + firstrun         | 108.50 |  96.00 |
| first authenticated render  | 122.63 |  96.00 |
| second authenticated render | 138.63 | 108.50 |
| third, fourth               | 138.63 | 108.50 |

The "before" column is the state with no provisioning drop. The "after" column is the state with the drop (see Provisioning Drop).

138.63 is 10.63 MiB past the 128 MiB limit. Provisioning a site and then viewing two pages on it exceeds the isolate by construction, and that is the first-run path of every new site. On the edge it appears as `Durable Object's isolate exceeded its memory limit and was reset`, captured twice on a deployed free worker. It takes every in-flight request on the object with it, plus a cascade of `Internal error in Durable Object storage caused object to be reset`.

#### Provisioning Drop

The drop keyed on linear memory runs between invocations. On a deployed paid worker the reset happens inside one invocation. The first authenticated `/admin/content` on each of four freshly provisioned sites went from the install's 108.50 MiB straight past the limit in a single render: 4,661-4,936 ms of cpuTime, `outcome: exception`, no message and no stack.

The control arm, with both drops commented out, shows the failure. The provisioned incarnation sits at 107,216,896 bytes of linear memory, and the first authenticated render grows linear memory to 136,970,240 bytes, past the ceiling on linear memory alone, with the whole isolate at 155,137,454 bytes. The test pool does not enforce the limit, which is why that run continued. `recycleIfOversized()` dropped the interpreter at the end of that invocation.

`/__migrate` and `/__firstrun` therefore drop the interpreter when they finish, as `/__enable` does. The serving incarnation starts at `INITIAL_MEMORY`. The peak over four authenticated pages is then 108.50, flat. That is linear memory. The whole-isolate reading for a serving object is 87.0% of ceiling (see Older Binary Breakdown).

Confirmed on the edge: provisioning four fresh sites on the previous build reset all four. The same provisioning on the fixed build produced zero entries in `wrangler tail --status error`.

The drop is conditional on there being a real interpreter to drop. A `{ stubbed: true }` renderer holds no wasm heap, so dropping it accomplishes nothing and removes the caller's stub. A migration spec drove itself to `done` and then answered 503, because the drop had taken the renderer it had installed. The drop reads `binary` behind a guard. An unguarded read threw `Cannot read properties of undefined` out of `fetch()` on the refusal path of a half-migrated site.

#### Recycle

`recycleIfOversized()` drops the interpreter at the end of an invocation when the object is oversized. `oversized()` fires on either threshold, and only once the heap has grown since the boot. The linear threshold is `RECYCLE_ABOVE_BYTES`, default 117,440,512 bytes (112 MiB). The whole-isolate threshold is `isolateAboveBytes()` (124 MiB, per its doc comment in `src/do/isolate.ts`). The linear default sits above the serving plateau of 108.50 MiB and below the first over-large rung. A serving object therefore does not recycle, and a freshly installed one always does. The recycle runs between invocations, because the old module's memory is reclaimed only once it is collected. Measured after the provisioning drop, the ladder above ends at 96.00 and stays there.

#### Fill Batch Budget

A fill batch is n workloads in one invocation, so the recycle cannot reach it. The batch is bounded by page count and a third budget. The wall-clock guard cannot bind, because the clock does not advance across a synchronous `php._run()`. At `fillBatchSize` 25, the first authenticated render on each of four freshly provisioned sites reset the object on paid. cpuTime was 2,213-4,944 ms, `outcome: exception`, no message and no stack, followed by the `Internal error in Durable Object storage caused object to be reset` cascade on every route of that site.

The batch ends early on the same threshold as `oversized()`, which hands the drop to the recycle at the bottom of the alarm. The paid profile sets `fillBatchSize` to 8 and the free profile to 5 (`src/ops/meters/plan-profile.ts`). The value of 25 is the one the measurement used. The `fillBatchSize()` helper in `src/do/levers.ts` passes 50 as its fallback.

`tests/integration/interpreter/recycle.spec.ts` carries the four properties, the cron control included. Each was checked against a build with the guard removed.

#### Allocator and Heap Limit

`getHeapMax()` returns 4,294,901,760, so the module declares no maximum. The 128 MiB ceiling is workerd's, enforced by `grow()` throwing. Emscripten catches that and retries with `cutDown = 1,2,4`, so a growth from the shipping peak degrades rather than aborting. The growth governor wraps `grow()` and can refuse it below that limit (see The Growth Governor).

`memory_limit` is not enforced. `USE_ZEND_ALLOC=0` is baked into the binary by upstream php-wasm, and two symptoms follow from that flag. `memory_get_usage()` reads 0, and an 8M cap holds 38 MB with no error. The cycle collector runs. Measured 2026-09-30 over 16 authenticated admin renders on one interpreter, `gc_status()` read 12 automatic runs and 10,042 collected. Calling `gc_collect_cycles()` after every render left linear memory identical (93.44 -> 102.50 MiB on both arms), so uncollected cycles are not what an admin session accumulates.

The consequence is availability. A runaway allocation does not stop at a catchable fatal that loses one request. It grows linear memory to the ceiling and takes the whole object with every session on it. The governor changes this for governed requests (see Superseded Explanations). `tests/integration/interpreter/allocator.spec.ts` pins both symptoms and the collector running.

#### Heap Restore Descriptors

A heap restore requires the open file-descriptor table to reproduce at the same fd numbers. Inode alignment does not matter. Dropping `/dev/urandom`'s fd throws `RandomException`. Dropping the three sqlite fds gives a locking-protocol error after an 80-120 s stall, which on the edge is a hung request.

#### Site Object Headroom

Measured 2026-11-22. A headroom ladder allocates 4 MiB `ArrayBuffer`s inside the object until the platform replaces the isolate, and reads how many fit. On a bare Durable Object on the paid account, it reads 216 MiB (9 of 9 ladders). Inside a freshly installed Thunder site object, it reads 156 to 160 MiB after `/recycle`, after `GET /` and after a logged-in admin page (3 replicates). One replicate was contaminated and is shown separately in the run's results. Linear memory was 0 at every step. Those pages rendered in another object, so the site object held no interpreter. The worker itself therefore costs 56 to 60 MiB of the ladder's units before PHP.

After a cache flush, which runs PHP in the site object, the ladder reads 36 MiB. That is about 58 for the worker, 72 for linear memory (32 MiB of it the C stack band), and about 50 attached to the running instance (the pack, the file system and glue heap, and the flush's own churn). The ladder counts in `ArrayBuffer` steps. A held buffer costs about 1.5 steps per MiB while wasm memory costs about 1.0, so these figures are on the ladder's scale, not in bytes.

A heap snapshot of the cold site object in local workerd reaches 28.8 MB. This snapshot is not the platform's accounting. The compiled PHP module is 15.2 MB of native memory, strings 6.7 MB (the bundle's own source text is 3.4 MB of it), compiled JavaScript 3.2 MB, `tinyimg` and `wasm3` 1.1 MB, and `ArrayBuffer` backing stores 0.9 MB. No large data buffer is held before PHP boots, so the baseline is code and source, which no paging reaches. Open: the gap between the local 28.8 MB and the deployed 56 to 60 (ladder units, see Site Object Headroom) is not explained by the snapshot.

#### Superseded Explanations

| explanation                                                                                                                | measurement that refuted or replaced it                                                                                                                          | mechanism now accepted                                                            | date       |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------- |
| cron alarms cause the pack-update reset                                                                                    | a sweep of 16 firings moves linear memory by nothing, on a cold interpreter and on a hot one                                                                     | the container rebuild's garbage, handled by the three closes in Pack Update Reset | not stated |
| the pressure-buffer collector reads success off a weak reference to the wrapper                                            | a weak reference to the small wrapper dies in a scavenge while the heap needs a full collection                                                                  | a boot after a drop reuses the dropped memory (`withImportedMemory()`)            | not stated |
| the recycle guard reads linear memory alone (trips at 133,636,600 bytes with the JS half, 581,128 bytes under the ceiling) | whole-isolate threshold read through `isolateNow()`; `/serve-stats` reports the four terms                                                                       | both thresholds, as `oversized()` reads them                                      | 2026-09-11 |
| 80 MiB initial linear memory                                                                                               | 64 MiB start (1,024 pages): 13-17 MB less per fresh isolate at the same boot CPU; a fresh farmOS deploy went from 10/13 with dozens of resets to 13/13 with none | the start size sets the cost of every fresh isolate                               | 2026-09-30 |
| the cycle collector never runs                                                                                             | `gc_status()` read 12 automatic runs and 10,042 collected over 16 admin renders                                                                                  | the collector runs; uncollected cycles do not explain the admin session's growth  | 2026-09-30 |
| a runaway allocation on a governed request takes the object with it                                                        | the growth governor refuses the grow, the run ends, the visitor gets a 503                                                                                       | governed requests fail alone; owner routes, provisioning and alarms are exempt    | 2026-11-23 |

### The Growth Governor

A grow of the interpreter's linear memory that would pass a cap is refused. A request that would take the isolate past the platform's kill line fails alone, and the object survives with every other request on it. The governor is on by default. `GROWTH_GOVERNOR=0` turns it off. `GROWTH_CAP_BYTES` sets a cap directly and wins over both. The code is `src/do/growth/cap.ts`, which wraps `grow()` through folio's `governGrowth`.

The cap is `max(boot + headroom + (JS side at the measurement - current JS side) - margin, boot)`:

| constant                                                      | value               | source                                                                                                                                                                                                                            |
| ------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| boot                                                          | 64 MiB              | `INTERPRETER_MEMORY.initial`, 1,024 pages                                                                                                                                                                                         |
| headroom, `GROWTH_HEADROOM_BYTES` (`STEADY_HEADROOM_BYTES`)   | 36 MiB (37,748,736) | headroom ladder on a deployed paid worker, 2026-11-23, interpreter resident at 64 MiB: stock Drupal after an admin page or a flush read 36 in 8 of 9 readings at a 240 s settle; Thunder after a flush read 36 (n=3, zero spread) |
| JS side at the measurement                                    | 19,187,577 bytes    | mount blob 13,012,361 and merged pack index 1,980,912 measured, plus 4 MiB of resident files (the ledger's estimate)                                                                                                              |
| margin, `GROWTH_MARGIN_BYTES` (`DEFAULT_GROWTH_MARGIN_BYTES`) | 4 MiB (4,194,304)   | assumed                                                                                                                                                                                                                           |

On stock Drupal the cap is 96 MiB. A staged cold pack takes the blob and index out of the ledger. The formula's result then rises by 14,993,273 bytes, and a larger resident set lowers it byte for byte. The derived cap is bounded by `GROWTH_CAP_CEILING_BYTES`, 108 MiB. A cold pack alone gives about 111 MiB, and the ceiling exists because of a cliff measured on a deployed paid worker on 2026-11-12: linear memory at 108 MiB read a retained limit of 228 MiB, and at 112 MiB it read 192 (cause unknown). An explicit `GROWTH_CAP_BYTES` is not clamped.

The cap applies once the interpreter has started, so it never refuses the boot itself. A cap below what the memory already holds is lifted to that size.

A refused grow makes the allocator fail. PHP prints `[error] Out of memory`, and the run ends in `exit(1)` without PHP's `catch` running. The object counts the run as governed only when the refusal counter moved during it, so an `exit(1)` with no refusal passes through unchanged. The object drops that interpreter and answers 503 with `x-cfw-growth-refused: 1` and `retry-after: 2`. The front worker repeats a GET or HEAD once and marks the reply `x-cfw-retried: growth`. A POST repeats only when the object proves nothing was saved and nothing left it (`x-cfw-rolled-back: all` and `x-cfw-effects: none`), the body is one buffer of 1 MiB or less, and `GROWTH_RETRY` is not `0`. The repeat carries a new attempt id.

Every such repeat, and the repeat after a fresh-first abort, runs under the fresh-attempt allowance: the cap plus 8 MiB, never above 104 MiB (`src/do/growth/retry.ts`). `GROWTH_RETRY_ALLOWANCE_BYTES` and `GROWTH_RETRY_CEILING_BYTES` override the two values. The allowance rests on a deployed Thunder configuration export. A 109,051,904 byte (104 MiB) cap refused when it grew from 108,920,832 to 109,248,512 bytes, and the code's comment says that run went on without a platform kill. It also rests on a fresh boot having more room than a warm one. The 8 MiB figure is a default, not a measured optimum.

Requests to `/__serve` without the `x-cfw-phase` header are governed. Every other object route, and any `/__serve` request carrying that header, runs with the cap lifted (`growthPhaseExempt` in `src/do/growth/cap.ts`). Provisioning, claim, install, modify, enable and restore legitimately grow linear memory past a serving cap, and a refusal there would leave the flow stuck. `/serve-stats` reports `growthCap`, `growthRefusals`, `governedRuns`, `rolledBackRuns`, `lastGoverned` and `growthExempt`.

**Deployed readings, 2026-11-23, one paid throwaway, six deploys of one build (`PLAN=paid`, no route).** All readings come from `/serve-stats` and response headers.

| reading                                                                                                                       | result                                                                                                                      | n                     |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| ordinary renders (anonymous `/`, `/user/password`, signed-in `/admin/content`, `/admin/modules`, status report)               | 200, refusals 0, governed runs 0, cap 96.0 to 96.03 MiB                                                                     | 3 rounds, 18 requests |
| cache flush at the default cap                                                                                                | 303, counters 0                                                                                                             | 3                     |
| at cap 72 MiB: a site information form post, and four exempt calls (a modify commit, an uninstall, the enable of two modules) | all answered, refusals unchanged at 30                                                                                      | 1 and 4               |
| forced refusal at cap 72 MiB, one PHP allocation of 100 MiB in a signed-in GET                                                | 503, `x-cfw-growth-refused: 1`, `x-cfw-retried: growth`, `retry-after: 2`, object alive, `/user/login` 200 after            | 1                     |
| the same allocation of 20 MiB                                                                                                 | first try refused, the repeat answered 200 on a fresh heap                                                                  | 1                     |
| the same allocation as a POST                                                                                                 | 503, `x-cfw-growth-refused: 1`, no `x-cfw-retried`                                                                          | 1                     |
| `GROWTH_GOVERNOR=0`                                                                                                           | `growthCap` null, the 100 MiB allocation answered 200                                                                       | 1                     |
| counters after the forced runs                                                                                                | each failed run adds 6 refusals (the allocator retries smaller sizes); a refused GET adds 2 governed runs, a refused POST 1 | 5 runs                |

Stock pages do not exercise the cap. Five admin pages on a fresh isolate stayed at 64 MiB of linear memory with the cap at 72 MiB, so refusal was forced with a probe controller. After provisioning and a claim, the spare memory held 87.31 MiB (n=1 claim), below the 96 MiB cap, so the cap was not lifted to the spare. A redeploy with a changed variable does not restart a running object. The alarm chain keeps the old instance and its old environment until the isolate is replaced, so a variable change needs a forced replacement before it reads.

Two windows exist where the default does not protect. Both readings are from the same build.

1. _The booting request._ The ledger counted the mount blob only after the mount loaded, so a fresh isolate read a cap of 119,850,873 bytes (114.3 MiB) before its first governed render (6 fresh isolates, all the same). An allocation of 75 MiB made by the booting request reset the object twice (n=2, no growth-refused header). `growthLedger()` returns the measurement-time ledger while the mount is not loaded, so the formula's 96 MiB applies. No deployed reading exists for that change.
2. _Right after a render._ The 36 MiB headroom is a settled figure, and the cap allows 32 MiB of growth the moment a render ends. The ladder with no settle read 28, 16 and 36 MiB after an admin page and 16, 16 and 48 after a flush (n=3 each). After a 240 s settle it read 36, 36, 36 and 36, 100, 36. With the cap at 96 MiB and the interpreter at 64 MiB after an admin render, one allocation of 50 MiB and one of 60 MiB reset the object (n=1 each, no governor header). Allocations of 30 and 40 MiB answered 200, and the isolate is replaced afterwards (n=1 each). The probe is one PHP allocation, not a stock page. A cap of about 76 MiB would hold at 16 MiB of headroom (derived: 64 + 16 - 4). It is not built, and it would refuse real renders that grow 12 to 32 MiB.

Enabling `jsonapi`, an exempt phase, answered with `x-cfw-retried: reset` once (n=1). An object reset inside an exempt phase is the exemption working as designed, and it is still a reset.

Open, not read: a completed config import under the governor (the single-import form answered 200 and the next POST got `ECONNRESET`, which is inconclusive), and Thunder and WordPress under the governor. WordPress has no ladder reading, so its headroom is assumed to be at least Drupal's. Its smaller pack blob (7.07 MiB read locally, against 12.41) gives it a higher cap by the formula.

### Slice Rollback (Tier 0)

A governed run is one `transactionSync`, so a refused grow rolls back what the run wrote (`src/do/slice.ts`). Rollback is on by default. `GROWTH_ROLLBACK=0` turns it off and returns to partial writes. The interpreter's `pib_run` is synchronous in this build (the glue's `ccall` ignores `async`, and there is no Asyncify or JSPI), so one run sits inside one transaction.

A request with no park point is one slice and rolls back whole. The 503 says "Nothing it did was saved" and carries `x-cfw-rolled-back: all`. A parked request (Redis, outbound HTTP, an external database) commits each slice at its park. A refusal in a later slice undoes only that slice. It answers `x-cfw-rolled-back: slice` and says the earlier steps were saved.

A wasm trap rolls the slice back too, and it still propagates its own message. A trapped run does not commit what it wrote, and a pool lane's forward buffer is restored with it (`isTrap()` in `src/do/run.ts`). The governed path calls `binary.ccall('pib_run')` inside `transactionSync` and never `_run()`. A spec that injects a fault by stubbing `_run` does not reach this path, so such a spec tests a seam and not production.

A PHP `exit()` is not a trap. The pinned interpreter survives it. The harness prints its reply from a shutdown function, and the slice commits its writes and returns the page. A fatal that is not a trap still commits what the run wrote, as an unwrapped run does. The settings write to KV is the one effect that leaves the object without being a row. It waits for the slice to commit and is dropped on rollback. Exempt phases are not wrapped. A cap-lifted run does not refuse, and a module enable writes about 20,533 rows that would then sit in one transaction for up to 31 s.

**Deployed, paid, one stock site, 2026-11-23.** A probe module wrote two `key_value` rows and then allocated. With the cap at 72 MiB and an allocation of 100 MiB, 10 of 10 POSTs answered 503 with `x-cfw-growth-refused: 1` and `x-cfw-rolled-back: all`. The row count read before and after was 409 both times, on every POST. With `GROWTH_ROLLBACK=0` and the same cap, the count rose by 2 on each of 3 POSTs (the second was not refused, since the heap was in a different state after the first refusal). A 32 MiB allocation did not refuse in 10 of 10 POSTs. It fits inside the 64 MiB the interpreter already holds, so the cap never grows. That is one site, one cap and one POST size, with no spread over cap sizes. It shows the platform undoes the slice's writes. It does not isolate whether a nested `cfwSqlTxn` inside the slice composes on the platform. Locally it does, as a savepoint.

**The cost of the wrapper.** Four arms interleaved on one deployed worker, each on a fresh isolate with 60 unique anonymous `/user/login` renders. `cpuTime` is from Workers Observability at 1 ms granularity.

| arm                | n   | `cpuTime` median / p90 / max (ms) | rows per request |
| ------------------ | --- | --------------------------------- | ---------------- |
| rollback on        | 60  | 7 / 18 / 45                       | 6.40             |
| rollback off       | 60  | 8 / 18 / 37                       | 6.46             |
| rollback on (A/A)  | 60  | 8 / 22 / 31                       | 6.35             |
| rollback off (A/A) | 60  | 9 / 21 / 39                       | 6.40             |

The on-minus-off median gap is 1 ms in both pairs, and the A/A gaps are 1 ms. The run cannot separate on from off, and a cost below the meter's resolution is not excluded. A first run at n=20 per arm read 11 ms on, 9 off and 8 for the A/A arm. Locally (workerd, `performance.now()`, a wall figure, n=20 interleaved, `/user/login` with the page and dynamic page cache bins emptied) the medians were 29 ms on, 31 off and 30 for the A/A arm, with 0 rows written per render in every sample. A write-bearing run charges the same rows with the transaction on and off (asserted equal, n=1, deterministic). Open: the commit latency of a long slice holding thousands of rows is not measured.

| superseded                                                          | replaced by                     | mechanism now accepted      | date       |
| ------------------------------------------------------------------- | ------------------------------- | --------------------------- | ---------- |
| a trapped governed run committed the writes it made before the trap | `isTrap()` rolls the slice back | a trap rolls back its slice | 2026-11-23 |

### Stepped Operations (Tier 1)

A module enable too big for one invocation runs one module per slice (`src/do/stepper.ts`). Each step runs through `run(code, after)`. The checkpoint hook runs inside the slice's transaction, so a step's writes and its cursor commit together or not at all. An interrupted step repeats whole, and a finished one never repeats. The enable route answers 202 with `done: false`, `next`, `total` and a poll URL that is the same URL. The last call answers 200 with the body a single run gives.

The planner is on by default. `STEPPED_OPS` unset or `1` steps an enable only when the modules it must install, times `STEP_MODULE_COST_MS`, exceed `STEP_BUDGET_MS`. `always` steps every enable, and `0` turns stepping off. `STEP_BUDGET_MS` defaults to 20,000 ms of PHP time. That is the design line of 25 s less a margin, and the margin is assumed. `STEP_MODULE_COST_MS` defaults to 12,000. That is the middle of the deployed cpuTime of four one-module invocations on a module site, boot included (11.9, 12.5, 14.1 and 15.9 s). A smaller site read 5.2 to 6.2 s. The default overstates a module, which errs toward stepping. The planner steps any enable of two or more modules (2 x 12,000 passes the 20,000 ms budget).

`STEP_FLOOR_MS` (default 20,000) is the least a step is charged against the budget, so an invocation runs one step unless a client lowers it. The host-call estimate does not separate sites. Two modules with the same call count ran 3.5 s and 11 s of cpuTime, and a module install of 72,575 calls, estimated at 9.4 s, ran 35.9 s. Two steps in one call took 23.9 s of cpuTime and 30.3 s of wall time, against a kill line between 30.3 and 32.4 s. The enable route is an owner phase. Its steps keep that phase, so they run without the serving cap.

Stepping bounds the largest step. It does not divide a single module's own install, and it adds a fixed cost per step. Locally (workerd, wall time, 3 fresh sites), enabling `migrate_drupal_ui`, which installs 3 modules, took 3,217, 3,297 and 3,239 ms and 7,872 rows as one call. Stepped, each of the three invocations took 2.9 to 3.3 s and 3,943 to 4,902 rows. The three together cost 5,016 more rows (+64%) and about 3 times the wall time. The boot floor is about 3 s per step locally.

**mantle2 enable, deployed, paid, 2026-11-23, n=1 run.** A single invocation of the same enable ended at 31,507 ms of CPU and 35,655 ms of wall time, outcome `exceededWallTime`. `limits.cpu_ms` read back as 300,000 from the deployed script, so the ceiling that killed it was not `cpu_ms`. With the planner defaults, the enable completed in two invocations: `cpuTime` 16,117 ms (wall 17,112) and 22,033 ms (wall 23,571), 38.1 s in all, outcomes ok and ok. Across the run's 209 Observability events, 208 were ok and 1 was canceled. None was `exceededWallTime` or `exceededCpu`. The next largest invocation was the claim at 7,404 ms. The margin from the 22.0 s peak to the 31 s kill is 9 s. The step count was not read, because the response bodies were not kept. The second invocation spent 22.0 s against its 20 s budget. The budget counts host calls times the virtual clock's per-call constant, and a step that burns CPU between calls is undercounted, so a heavier step could cross the line. Whether any single module is over the limit is not shown.

| superseded                                                                                                                                            | replaced by                                                                    | mechanism now accepted                              | date       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- | ---------- |
| the stepper re-imposed the serving cap on a step, so the first step's grow was refused (the kernel boot and plan alone held 95.8 MiB of a 96 MiB cap) | steps keep the phase of their caller                                           | the enable route's exemption applies to its steps   | 2026-11-23 |
| `STEP_MODULE_COST_MS` read 6,810 ms                                                                                                                   | 12,000 ms, the default above                                                   | the planner steps any enable of two or more modules | not stated |
| the planner stepped an enable only at three or more modules                                                                                           | the planner steps any enable of two or more modules (2 x 12,000 passes 20,000) | the two-module rule                                 | not stated |

**Open: mantle2's install is one step of 23.8 to 35.9 s of CPU, and the report cannot say why.** Two deployed runs of the same build read 23.8 and 35.9 s (n=1 each, call counts not kept). The planner's counter charges every host call 0.13 ms (`kappa` in `src/runtime/virtual-clock.ts`). mantle2's small steps match it within 10% at 0.133 to 0.144 ms per call (five steps, deployed). Its install makes 72,572 calls locally at 0.137 ms each, 9.9 s, so 14 to 26 s of the deployed figure is unaccounted for: more calls, heavier calls, or compile (derived by subtraction). Writes explain little, since the twelve largest tables hold at least 6,878 statements and about 90% of the calls are not row writes. Their kind is unmeasured. A serialization step on another site read 14,068 ms with its calls unread, which is 0.37 ms per call if it made mantle2's count, 2.7 times the rate.

The causes below are hypotheses, in the order they look likely. None is tested:

1. the call mix, with syscalls or heavier SQL than the single `kappa` assumes;
2. compiling every included PHP file, because opcache is compiled in and disabled;
3. first-touch reads through the lazy pack;
4. router rebuilds, which are 5,928 of the 14,737 rows the install wrote locally;
5. a container rebuild per one-module step;
6. platform variance, which two runs cannot separate from the rest.

Nothing measured here shows an install under 15 s. Batching modules that share a container group into one `install()` call would save the extra rebuilds, and its size is unmeasured. Precomputed module info and a class map, or opcache for module code, are the two ideas that could reach 15 s, and only if the call mix or compile dominates. The cheapest way to settle it is to keep each step's reply (calls, trace, driver counts, `inflateStats`, router dumps), split the call count by import name in one local run, and then repeat deployed at n of 5 or more.

**Config import, deployed, paid, 2026-11-23.** The `cim` job runs the importer in beats of at most 10 operations over a fresh importer. Its state lives in Drupal's `state` table, and its cursor commits inside the step's transaction. On a stock site (178 config objects, 213,026 bytes of payload, 87 labels changed), the third deployed attempt processed 87 of 87 operations in 9 beats of 10, 10, 10, 10, 10, 10, 10, 10 and 9. `cpuTime` for the 7 beats read was 3,110 ms at most (the first carries the kernel boot), with wall time at most 3,726 ms, 0 growth refusals, and 3,771 rows written by the whole run. Local specs stub PHP and cannot see two defects that deployed runs found: a booted kernel that has not loaded the legacy includes (`Undefined constant ...SAVED_UPDATED`), and a `.module` file that is not loaded (`Call to undefined function Drupal\views\Entity\views_invalidate_cache()`).

Open: a reset between two beats on the platform, an import that installs extensions (an install costs a whole beat), and the 202 contract for `cim`, whose poll answers 200 with `done: false`.

### Fresh-First Routes

An interpreter that has served pages holds every class it compiled, and PHP never unloads one. A cache flush therefore rebuilds the container and the router on top of that code, and it peaks higher on a warm interpreter. A request on the `FRESH_FIRST_ROUTES` list, with an interpreter resident, makes the object abort itself with `ctx.abort()` before any PHP runs. The front worker repeats the request once with `x-cfw-retried: abort` (`src/do/fresh/first.ts`, `src/do/fresh/first-run.ts`, and the repeat in `src/site/hop.ts`).

Abort is the default. With the variable unset, the list is `POST /admin/config/development/performance`, the form whose Clear all caches button is the flush. Saving the same form also matches and pays the same boot. `abort` alone means the same. `0` or an empty value turns the mode off. A comma list of `METHOD /path` entries (a bare path means POST) replaces the built-in route. The abort happens before anything has run, so the repeat is safe for any method. The repeat runs under the fresh-attempt allowance, which lets it grow the cap by 8 MiB up to a ceiling of 104 MiB (`src/do/growth/retry.ts`). The object writes a durable record before it aborts, and the repeat completes it. `/serve-stats` `freshFirst` shows the count and the last record.

The in-request drop and the diagnostics built around it are deleted: the transition lock, the event trace and the probe route. The mode that replaced them is abort.

| superseded                                                                                                                                                                                                                                                                             | replaced by                                                                         | mechanism now accepted                                                  | date       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------- |
| in-request drop of the interpreter, gated on the dropped host graph being collected before the next boot (n=15 gated runs plus calibration calls): in all 13 gated runs the first attempt still died on a platform reset, 11 of them 78 to 150 ms in; both plain controls answered 503 | `ctx.abort()` before any PHP runs, and the front worker's repeat on a fresh isolate | the in-request drop cannot carry the flush: a platform reset follows it | 2026-11-23 |

Abort is the default on the strength of a deployed Thunder chain of three runs on one frozen worker state, 13 of 13 rows each. The abort was exercised in two of them. The third had an alarm reset replace the isolate before the POST, so no interpreter was resident. Those were experiment runs and count toward no certification.

The abort removes the platform reset on the flush POST and does not remove the peak. In one single abort run on Thunder, the repeat was still refused at 100,466,688 to 100,728,832 bytes against a 100,671,478 byte cap, the same step as a run with no abort. In the third chain run, the repeat reached 106,823,680 bytes of linear memory, above the 100,667,119 byte default cap, so the allowance was in use. Whether the repeat lands on a fresh isolate is not established, because `ctx.abort()` resets the object and does not always replace the isolate (see What Holds the Bytes at the Flush Peak). Every deployed figure in the next two tables is of the in-request drop. That mode is deleted, and its figures are kept as the measurement that priced it.

Local, stock Drupal, workers pool, heap break read from the allocator's chunk chain (n=2 per arm unless stated; readings identical to 0.05 MiB):

| operation                                                   | warm interpreter                     | fresh interpreter |
| ----------------------------------------------------------- | ------------------------------------ | ----------------- |
| cache flush (the fresh arm served one anonymous page first) | 76.51 to 76.52 MiB (n=4 across runs) | 54.69 MiB         |
| config import, 111 objects                                  | 66.49 to 66.50 MiB                   | 46.14 MiB         |
| update-database flush unit                                  | 76.54, 76.71 MiB                     | 50.24, 50.24 MiB  |

Config import and update-database are not on the list. The stock import runs as batch steps, and the update-database slices run on owner routes. Neither is one page request that a list entry can match, and both stay under the cap on a warm interpreter.

Deployed, paid, stock Drupal, governor at its default, five interleaved rounds per arm (an admin page pair, then the performance form's Clear all caches), one site per arm. The "list on" arm is the in-request drop, which is deleted. It is kept as the measurement that priced it.

| reading                                | list on, drop (n=5)                              | list off (n=5)                                   |
| -------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| flush POST `cpuTime`, ms               | 9,409, 8,710, 8,351, 8,586, 8,710 (median 8,710) | 1,966, 1,382, 1,816, 1,343, 1,600 (median 1,600) |
| flush POST `x-worker-ms`, ms           | 9,620 to 11,026                                  | 1,412 to 2,147                                   |
| linear memory after each flush, MiB    | 87.31 five times                                 | 87.31, 93.81, 95.81, 95.81, 95.81                |
| refusals / governed runs after round 5 | 0 / 0                                            | 6 / 1                                            |

No flush POST was refused in either arm (10 of 10 answered 303). The one refusal in the off arm was a `GET /admin/content` in round 3 at 95.81 MiB against a 96.0 MiB cap. The front worker repeated it, and the repeat answered 200. On stock Drupal, the drop did not keep the flush alive. It kept the interpreter low afterwards. The price was +7.1 s of `cpuTime` at the median per flush and 9.6 to 11.0 s of wall time, against 1.4 to 2.1 s. It also cost a second cold compile on the next admin page (5,886 to 6,464 ms, four readings). A site whose flush fits under the cap on a resident interpreter pays this for nothing.

The abort default pays a boot as well, and one deployed reading of its price exists. In the Thunder chain above, the aborted first invocation cost 35 and 57 ms of `cpuTime`. The repeat cost 7,912 and 13,681 ms (wall 8,930 and 15,532 ms), against 15,541 ms for the third run's flush, which ran on a fresh isolate and did not abort. These are three single runs on a different fixture from the table. They say the repeat is a full flush on a cold object, and they say nothing about a stock-Drupal median. The abort fires on every flush that meets a resident interpreter, so a site whose flush fits under the cap on a resident interpreter pays the boot and the repeat for nothing. That cost is derived and was not measured on stock Drupal.

Open, and not closed by the abort. The alarm after a flush: in all three chain runs, an alarm that starts right after the flush replaces the isolate again. One run had an alarm reset 5 ms after the repeat ended, and another had one about 7 s after. A transition lock held across the render, since deleted, did not stop it. With the lock on, 3 of 10 runs took the reset, and 2 of 2 hot-start runs did. The trace shows the alarm entering after the render released the lock, while the POST's response was still finishing. Only two hot-start runs could be produced, so that is thin evidence. The reading of two events in one isolate comes from the traces and was not tested directly. The reset family after a flush stays open.

Open: the shipped boot image. The images under `assets/bootimage/` (`pack`, `claimed`, `wordpress`) must carry the driver digest that `src/ops/driver-digest.ts` declares. The digest on the tree is `9b8868faa720af3b`. This pass did not confirm the digests the images carry. A mismatch makes every site read "context differs" and boot plain until `bun run assets:drupal:bootimage` is rerun on the build machine, and `bun run check:bootimage:drupal` fails on any such difference. A flush does not refuse a matching image. A local run with a matching image used it before the flush, inside the flush POST and after it (n=1).

### What Holds the Bytes at the Flush Peak

Measured locally on the pinned interpreter (8 MiB stack), stock Drupal, workers pool. This build has no Zend allocator (`USE_ZEND_ALLOC=0`), so `memory_get_usage()` reads 0. The instrument is a walker over dlmalloc's chunk chain, started at the stack base. It reports bytes in use, free bytes and the heap end (`brk`). Two back-to-back reads differ by 0 bytes (n=2), and the chain walks clean on 8 independent fresh sites. `linear`, which the governor and the platform meter see, is `brk` rounded up by the growth rung, not demand. `brk` 60.6 MiB reads as 73.3 linear, and 76.5 as 89.1, a slack of 12.6 MiB.

The start state is deterministic: 57.51 to 57.53 MiB in use and `brk` 60.55 to 60.63 across 8 fresh sites. `drupal_flush_all_caches()` on that warm interpreter adds 15.3 MiB in use (`brk` +15.96). The container rebuild adds +11.23 (445 files, 1.76 MB of source), the router rebuild adds +4.41 (225 files), and the rest is under 1. A second flush adds 5.4 and a third 0.3. Declared classes never fell in any step, and the count was monotonic over 40 or more samples.

| what holds the 57.5 MiB warm heap                    | MiB                            | method                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| compiled code for 2,217 files (12.38 MB of source)   | 36.2 (band 21.3 to 39.3)       | derived: 3.07 bytes per source byte, from 481 unloaded core files in 30 batches of 15 (batch min 1.80, max 9.34), applied to the loaded source. The calibration files are comment-heavy, so the band is wide |
| all 517 initialised services                         | 1.95                           | measured, the retained size of the services array                                                                                                                                                            |
| largest single service (`plugin.manager.views.join`) | 1.01                           | measured                                                                                                                                                                                                     |
| container definitions (787)                          | 0.49                           | measured                                                                                                                                                                                                     |
| class static properties (54)                         | 1.24                           | `serialize()` length, a lower bound                                                                                                                                                                          |
| named object state, total                            | about 3.8                      | derived, the sum of the rows above                                                                                                                                                                           |
| unattributed remainder                               | about 17.5 (band 14.4 to 32.4) | derived by subtraction. Interned strings, plugin definition arrays and allocator headers are a hypothesis                                                                                                    |

Compiled code is not evictable at object level, and it is most of the heap. Named object state is about 3.8 MiB, under 5% of the 76.5 MiB flush peak. No structure passes 5 MiB, so no object pager is built. The conclusion survives the whole compiled-code band, and the exact split does not. A flush run on a fresh interpreter peaked at `brk` 49.49 MiB, against 76.53 warm: 27.0 MiB (35%) lower (n=1 per arm, both deterministic across their runs). Enable slices on a fresh interpreter peaked at 57.8 (`token`) and 65.1 MiB (`jsonapi`).

Two further findings. Freed memory is reused. After a free, allocations of 4.4 MB of small strings and several larger ones added 0 to `brk`, so evicting before a peak allocation would lower the high-water mark. Fragmentation costs show in the first allocation after a long run: 3 of 6.4 MiB free was not usable for a 4 MiB request. The old container also survives a flush. A `WeakReference` to it is alive after the flush and a collection (n=2), and the next render frees about 5.3 MiB. Three holders keep it, and each was cleared before the next search: `$GLOBALS['middleware']`, set at script scope before the flush; `Symfony\Component\Mime\MimeTypes::$default`, whose guesser holds a closure bound to the old container; and `Renderer::$contextCollection`, which keeps the POST's `Request`, whose `exception` attribute holds the form builder. The freed bytes are reused by the next request before its own peak, so releasing the holders earlier would change no peak, and it is not done. `gc_collect_cycles()` after each flush step lowered `brk` from 76.54 to 75.17 MiB (n=1 each).

Open: Thunder, a heavy config import and a deployed reading were not run. Every figure here is local, with no CPU claim.

**What holds a dropped interpreter's bytes, deployed, 2026-11-23.** Read on a deployed probe worker with a stock pack, with sentinels on the dropped interpreter's graph (n=15 gated runs plus the calibration calls). Three platform facts came out of it.

- A `FinalizationRegistry` runs its callbacks only while the registry itself is reachable. A registry made per call is collected and never fires, so the first two attempts proved nothing.
- A major collection in workerd came from about 8 to 16 MiB of external `ArrayBuffer` pressure (20 to 32 MiB on a tiny worker). It did not come from JS heap garbage, and it did not come from waiting 10 s idle.
- `ctx.abort()` resets the object and sometimes keeps the isolate. 10 of 10 aborts of a lone object in a tiny worker came back with the same isolate token. An abort of one object in a two-object isolate left the co-tenant alone. In the Drupal chains, the isolate id changed in 2 of 3 govcms runs and 2 of 3 Thunder runs.

The host graph is released unless `RELEASE_HOST_GRAPH=0` is set, and the release is skipped while sockets are open (`src/ops/release-host.ts`). Without the release, a dropped interpreter's `Module`, `FS` and file tree were not collected, although collections ran. What holds the `Module` is not named. With the release, the root and the large file buffers were collected within one nudge. Same-class objects shared an isolate in 7 of 80 (8.75%) on the tiny worker, and in none across two classes.

### The Route Census, Deployed

Measured on a deployed paid worker with the governor at its default and `MEMORY_TRACE=1`. One deploy per CMS, n=3 drives per route, cold step through a recycle. Linear is the object's own reading. Meter is the platform's row MiB. `cpuTime` is from Workers Observability on the paid plan, which cannot show a refusal against the free 10 ms cap.

| stock Drupal route | linear MiB min / p50 / max | meter MiB min / p50 / max | `cpuTime` ms min / p50 / max |
| ------------------ | -------------------------- | ------------------------- | ---------------------------- |
| front              | 64.0 / 69.6 / 73.3         | 118.7 / 149.4 / 165.0     | 13 / 3,179 / 3,413           |
| auth-front         | 64.0 / 64.0 / 64.0         | 141.1 / 141.1 / 150.8     | 4,552 / 5,226 / 6,600        |
| admin              | 64.0 / 64.0 / 64.0         | 140.7 / 140.8 / 153.9     | 4,541 / 5,793 / 8,356        |
| flush              | 64.0 / 64.0 / 64.0         | 162.1 / 162.9 / 170.9     | 1,573 / 2,606 / 3,715        |
| cron               | 64.0 / 64.0 / 64.0         | 173.1 / 173.7 / 174.0     | 2,830 / 2,940 / 3,609        |
| module-enable      | not read                   | 132.2 / 152.6 / 169.5     | 3,126 / 13,775 / 14,684      |

| stock WordPress route | n   | linear MiB max | meter MiB p50 | `cpuTime` ms p50 |
| --------------------- | --- | -------------- | ------------- | ---------------- |
| front                 | 3   | 64.0           | 111.4         | 1,715            |
| post                  | 3   | 64.0           | 128.5         | not read         |
| login-get             | 3   | 64.0           | 112.1         | 1,083            |
| login-post            | 3   | 64.0           | 109.9         | 3,106            |
| admin                 | 3   | 64.0           | 113.3         | 1,791            |
| post-new              | 3   | 64.0           | 118.8         | 2,214            |
| heartbeat             | 3   | 64.0           | 110.1         | 1,135            |
| rest-posts            | 3   | 64.0           | 112.0         | 1,124            |
| rest-me               | 3   | 64.0           | 112.1         | 1,110            |
| cron                  | 3   | 64.7           | 112.2         | 1,276            |
| plugin-activate       | 1   | 64.0           | 149.8         | 807              |
| media-upload          | 3   | 64.0           | 134.8         | 1,533            |

Across the 18 Drupal drives and the 34 WordPress drives, the highest linear reading is 73.3 MiB (Drupal front, drive 2). No drive passes 76 MiB, and none is refused. Verdicts are empty, and the interpreter incarnation is unchanged on every drive that has a verdict. The smallest margin under 76 MiB is 2.7 MiB. WordPress drops its interpreter after every render, so its linear figure is per render. Only cron grew past 64 MiB, to 64.7. The highest meter reading is 174.0 MiB (Drupal cron), under the 203 MiB kill line.

Joomla has no route census. Its deployed figures are the 2026-12-27 lane readings (209.3 MiB lane peak, 187.3 MiB site object, both on the platform meter), recorded in [Prerender Lane Measurements](docs/configuration/serving/page-cache.md#prerender-lane-measurements). The WordPress census above is the only per-route CMS record of this kind.

Caveats that bound the claim:

- `recycled` is false on 9 of 18 Drupal drives (admin all 3, module-enable all 3, auth-front 2 of 3, front 1 of 3). Those drives may not have started on a fresh isolate, so their 64.0 readings may be warm. The WordPress table does not report the flag.
- The WordPress plugin-activate row is n=1. The page offered no inactive plugin for two of the three drives.
- Module enable reports no linear figure, because its demand record was empty.
- The WordPress post route has no `cpuTime` join, and the instrument does not say why.
- Routes the script does not drive are not measured here: login, config sync and export, node create, config import, admin modules.
- The cost of the census on the account meter was not read.
- The instrument has four gaps, all in the instrument and none in the source. It deploys `PLAN=free` unless the overlay adds `PLAN=paid`. It writes no JSON for a deployed run. Its account-wide inventory diff exits 1 when another job touches the account. Its table omits `recycled`.

### The Elastic Interpreter (Tier 2)

Tier 2 replays a refused page request on an interpreter whose memory is paged, so a request that needs more than the cap completes at a higher CPU cost. The objective stays open: a route that needs more linear memory than the platform allows must finish. The mechanism was closed for a structural reason. The memory limit and the wall limit are one budget on this platform, and the translation spends the second to buy the first. The translated build adds 30.4 MB of module and costs 2.2 to 4.4 times the CPU. One invocation ends at about 30 s of wall time whatever `limits.cpu_ms` says. No byte of one isolate can be shared with another, so paging to SQLite is the only elasticity there is.

The translated-interpreter seam is absent from `src/`. `ELASTIC_EXECUTOR`, `x-cfw-escalated` and `x-cfw-tier` have no references there. The build and probe live in `experiments/elastic-tier/`. `notes/elastic-interpreter.md` holds the deployed runs, the five structural reasons, and what would reopen the mechanism.

Open: the Tier 2 closure and the code disagree. `src/do/elastic.ts` still exists, and four live modules import it (`src/do/fill.ts`, `src/do/heavy-routes.ts`, `src/do/continuation.ts`, `src/do/render-job.ts`). Keel's defaults set `ELASTIC_TRIGGER=refusal`, `ELASTIC_STORE=packed:6` and `ELASTIC_FRAMES=800` (`KEEL_DEFAULTS` in `src/do/keel-switch.ts`). With those defaults, a refused step reruns on the paged interpreter through `rerunPagedAfterRefusal` (`src/do/elastic.ts`). The translated seam stays closed. The paged tier that replays a refusal runs by default, so "Tier 2 closed" must not be read as "no elastic code runs" (`KEEL_DEFAULTS`, `src/do/keel-switch.ts`).

What handles the over-cap case today: the governor, the slice rollback, the stepped enable, the repeat on a fresh interpreter, and the abort that starts one.

**The mechanism, built and measured once.** A Binaryen pass rewrites an existing wasm so that each non-exempt load and store goes through a 64 KiB page table, with a host pager that owns the table. The pass ran over the shipped `php8.5.tuned.wasm` (14,216,041 bytes), so no PHP rebuild is needed. It lives in folio's research scripts, which the published package does not carry. The module has 1,245,222 memory accesses (842,508 loads and 402,714 stores). Of these, 62.1% are exempt (stack and constant low addresses), and 472,522 are checked.

| module                            |      bytes | growth over native |
| --------------------------------- | ---------: | -----------------: |
| native                            | 14,216,041 |                    |
| call shape, exempt                | 18,607,583 |         +4,391,542 |
| inline, exempt, dirty write table | 44,590,928 |        +30,374,887 |

All of the growth is in the Code section. The 44.6 MB module fits the 64 MiB bundle with 3,555,043 bytes to spare (94.7%) against a baseline of 18,962,893.

**Speed.** Locally (workerd, `performance.now()` around the render, a wall figure, page and dynamic page cache bins emptied), the elastic module took 2.5 to 3.2 times the native render at 4,096 and 512 frames. It took 6.7 to 11 times at 256 frames (native n=4, elastic n=3 per route). For `/`, the medians were 55 ms native and 153, 118 and 367 ms elastic. The deployed `cpuTime` readings on a Thunder object ran 2.2 to 4.4 times native (n=1 each, in `notes/elastic-interpreter.md`). Folio's earlier per-access overhead of 0.78 to 1.58 reads as a ratio of 1.78 to 2.58. The deployed ratios start inside that range and run well above it, and n=1 readings do not narrow it.

Equality with native is proven for 2 of 5 routes (the 403 and 404 pages, after normalising form ids). The other three differ only at the first mismatch offset, where native also differs from itself. They were not compared past that offset.

**The second research write-up.** A second memory write-up (`.remember/memory/problem_2/Memory Problem 2, Answered_ Page the Code, Not the Data.md`) takes the heap attribution above as its premise. Data is about 7% of the warm heap, and compiled code about 63%, so it pages function bodies, not arrays. The mechanism pages a function's opcodes at the call boundary, folded into the run-time-cache NULL test that every call path already makes, so a resident call gains no instruction. The write-up derives 10 to 22 MiB recoverable on the warm heap (central about 15). It projects the 76.5 MiB flush peak at 50 to 67 MiB with the container fix, and it moves the translated build off the request path.

What it proves is exactness of its own model under three stated lemmas: frames are the only holders of code pointers, aliases are registered, and run-time caches are parked. It reports 3,000 of 3,000 generated programs exact over 77,970 evictions and 68,427 refaults. Controls fail on 471 programs (no alias registry) and 2,621 (evicting live frames). An explicit entry test cost 2.4 to 7.6 ns per call on its sandbox kernel, against 0.4 to 3.0 ns when merged into the existing test. All of it is local, on hand-built wasm kernels and JavaScript models, on one vCPU. None of it is PHP.

Open in the write-up: no PHP build exists. The 63% share rests on a calibration band of 37 to 68%. Every recoverable figure is derived. Whether each entry path in the pinned source tests the run-time cache for NULL is unread (its own confidence is 0.70). Its seven pre-registered gates are unrun. Its stated confidence that the warm flush peak reaches 64 MiB or less is 0.50. `notes/elastic-interpreter.md` records that evicting function bodies and doc comments recovered 6.4 to 9.1 MiB against a 10 MiB bar. That is below the 10 to 22 MiB this write-up derives. Whether that run is the same mechanism is not stated there, so the derived figure is neither confirmed nor refuted.

A platform survey, labelled as summaries of fetched pages and not full text, found `memory.discard` at Phase 1 of the WebAssembly process, with no V8 implementation located. It also found that linear memory cannot shrink under the specification. Neither was verified against workerd.

#### Paged Load of `/admin/modules`, Local Workerd, 2026-12-26

Measured on local workerd on paisley-park (24 cores, a shared host at load 2 to 9). The route is varbase `/admin/modules`, with 2,557 to 2,643 included PHP files. Nothing was deployed. Each cell is two loads, so the ranges show the spread across those two; n is too small for more.

| configuration                                             | cold load                              | warm load            |
| --------------------------------------------------------- | -------------------------------------- | -------------------- |
| unpaged interpreter, memory caps lifted, interpreter kept | 10.7 to 13.2 s                         | 4.7 to 4.8 s         |
| unpaged, fresh interpreter each load                      | 28.1 s (first request of a new server) | 6.3 s                |
| paged, one slice (no cuts), 64 and 104 MiB arenas         | 30 to 33 s                             | 23.4 s (both arenas) |
| paged, sliced, defaults                                   | 80 to 175 s                            | 49 to 69 s           |
| paged, slices of 2.4M polls                               | 51 s                                   | 35 s                 |
| paged, slices of 6M polls                                 | 49 s                                   | 29 s                 |

- Unpaged, the render holds 162.3 MiB of linear memory and 168.7 MiB for the isolate, over the 128 MiB limit. That is why it pages.
- A default paged load runs about 83 slices, roughly 180,000 to 410,000 polls each, because the slice budget scales with the arena's frame count. Each slice ends by saving its pages.
- opcache with a prebuilt read-only cache (2,509 of 2,557 files served from it) made no material difference: 147 s and 62 s against 137 s and 64 s with it off, with waits removed in both. The cache held 2,587 files, 41 MB raw and 17.6 MB packed. Four processes each compiled a quarter of it in about 60 s.
- With a prebuilt cache and the default memory guard, the cache's bytes pushed the isolate over the guard in 51 of 52 slices.
- wrangler `keep_names: false` changed nothing (78.6 and 68.6 s, against 79.2 and 68.9 s).
- The site database was 456 MB: 218 MiB of saved pages (capsules, 187 rows) and 157 MiB of module files. A first load reads much of it from disk.
- A CPU profile overstated small costs (tracing, the `__name` helper). A/B runs did not confirm them.
- Profiled on one warm load each, fresh interpreter, at load 8.5: unpaged took 9.4 s with 73% inside the engine (about 7 s), paged one-slice took 27.3 s with 83% inside the engine (about 23 s). The engine is about 3.3 times slower paged on this route. The cause is not established; page movement and compression in JavaScript are a small share of it.
- With the adaptive slice size (up to 4 times `KEEL_MAX_SLICE_POLLS`), two repeat runs read 44 to 57 s, which overlaps the default's 49 to 69 s. No gain is established.

All runs above include the first two changes below; only the adaptive re-timing includes the third. Three paged-lane changes are in the same working tree: the memory guard reads the bytes a paged session holds, not its paged address space (`src/do/recycle.ts`, `src/do/elastic.ts`); a chain starts its next slice without waiting for the previous commit (`src/do/stepper.ts`); and a fast slice lets the next one be larger (`src/do/slice-budget.ts`, `src/do/continuation.ts`). These are local workerd figures and nothing here is verified on Cloudflare. `docs/architecture/paged-interpreter.md` describes the behaviour.

### Bundle Size

The ceiling is 67,108,864 uncompressed bytes, the same on free and paid. Only the uncompressed upload counts; Cloudflare removed the compressed limit on 2026-09-04 ("There is no compressed size limit. Only the uncompressed bundle size counts."). `SIZE_CEILING` in `scripts/measure/bundle-size.ts` holds that constant, and `bun run release:check` (`scripts/release/payload.ts --check-bundle`) prices each deploy config against it using wrangler's `Total Upload` line. The tree measures about a fifth of the ceiling (unmeasured; `bun run release:check` prints the current figure).

The gzip figure is reported and not limited. Scoring a bundle against gzip is retired.

| Believed                                                       | Replaced by                    | Mechanism accepted                                                  | Date       |
| -------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------- | ---------- |
| Free ceiling 3,145,728 bytes, measured after Cloudflare's gzip | 67,108,864 bytes, measured raw | Compressed limit removed; the uncompressed bundle is the only limit | 2026-09-04 |

While that limit applied, gzip could not compress what was already compressed, so shipping the interpreter as a compressed frame in a `Data` module saved 997,878 bytes in one change, more than four times what the whole extension-removal programme achieved. The frame is not on the shipping path. `driver.json` (528,793 bytes at the time of that measurement), `prefill.json`, `drupal-pf/` and `drupal-sql/` are assets and already sit outside the bundle.

A grep for the constant found the first copy and missed two. `scripts/measure/php-version-headroom.ts` and `scripts/measure/size-report.mjs` held their own copies, and the first had a spec that asserted PHP 8.5, the shipping version, did not fit. Both scripts and the spec are deleted. The arithmetic they did is answered by `release:check`. A green test that asserts the opposite of production is the strongest form of this failure. When a platform limit moves, grep for the constant and for copies that only their own spec imports.

#### Gzip Figures for the PHP Versions

Wasm plus glue, `gzip -9`, from binaries that each passed `inspect-build.sh --expect-static --expect-rc`. This is a gzip figure on a `.wasm`, not a wrangler bundle figure. No date is recorded for these rows.

| PHP |      wasm |    glue |     total | delta against 8.3 |
| --- | --------: | ------: | --------: | ----------------: |
| 8.3 | 2,757,693 | 119,162 | 2,876,855 |                 0 |
| 8.4 | 3,756,464 | 122,782 | 3,879,246 |        +1,002,391 |
| 8.5 | 3,686,964 | 146,358 | 3,833,322 |          +956,467 |

8.4 costs 5.8x the pessimistic estimate: +1,002,391 against a bracket of +144,935 to +173,830. Drupal requires ext-dom, and 8.4 vendors lexbor inside `ext/dom` for `Dom\HTMLDocument`, so no trim reaches it. As LTO bitcode, `ext/dom/lexbor` is 4,195,780 B in 8.4 and 0 in 8.3; Zend, ext/standard and main each move under 2%.

8.5 is smaller than 8.4. It promotes lexbor to its own always-on `ext/lexbor` and drops the CJK encoding tables (`gb18030` 767,216 + `big5` 615,108 + `euc_kr` 600,052 + `jis0208` 254,996 + `jis0212` 194,244 B of bitcode), replaced by one 825,364 B `multi.o`. That pays for all of `ext/uri`, including uriparser, with change left over.

#### The Brotli Frame

The shipping interpreter is a raw `CompiledWasm` import with no compression frame (`src/runtime/php-binary-raw.ts`). The seam takes 5 ms of the 33 ms worker startup (see Worker Startup). The figures in this section are from the brotli frame, which is not on the shipping path. They are kept because they price the decode and the bytes.

Measured 2026-08-30, two frames of the same binary: 2,671,745 bytes of zstd and 2,485,488 bytes of brotli. Each inflates to 12,234,575 bytes, byte for byte identical, with 4,118 exports. The inflate runs at module scope through `node:zlib`, which carries brotli and zstd and is the only place either can run, because wasm codegen is forbidden at request time.

On `wrangler deploy --dry-run`, the pair moved the bundle from 2,981,406 to 2,775,429 gzipped bytes, a change of -205,977. The change came in three parts: the better frame, the 25,473-byte `zstddec.wasm` that no longer ships, and `fzstd` plus cartridge's inflate helper. A full Drupal 11 page rendered from the result on local workerd.

`lgwin` 22 costs 18,738 bytes against 24 and asks the decoder for a 4 MiB ring buffer instead of 16 MiB. The frame inflates at module scope inside a 128 MiB isolate, so the isolate ceiling is the constraint. Revisit only with a measurement of module-scope peak on a deployed object. Measured and rejected: `lgwin` 20 costs 95,244 more; `large_window` 30 is 3 bytes worse than 24.

The brotli inflate costs startup time, and the bytes it buys are worth more. Three inflate arms on the same 12,234,575-byte binary, interleaved, n=25, on node. This is a proxy: `Date.now()` does not advance inside a Worker isolate, and the in-isolate probe read 0 ms for every arm.

| arm                                          |     min |  median |     max |
| -------------------------------------------- | ------: | ------: | ------: |
| wasm-zstd, the previous shipping path        | 17.7 ms | 18.6 ms | 47.6 ms |
| native-zstd, `node:zlib`                     | 11.2 ms | 12.4 ms | 27.2 ms |
| native-brotli, the 2026-08-30 shipping frame | 27.5 ms | 28.8 ms | 35.2 ms |

Brotli is +10.2 ms against the wasm-zstd path and +16.4 ms against native zstd. Brotli's context modelling buys the smaller frame and costs the decode; that is one mechanism with both effects.

The meter is isolate startup, not cold boot. The inflate runs at module scope and is charged to `Worker Startup Time`. The 1,398 ms figure is a different meter: PHP's boot plus Drupal's bootstrap, charged per invocation on a cold object. Dividing by 1,398 ms prices the inflate against the wrong meter and gives 0.7%.

On the edge, the difference is not measurable. Deployed to a throwaway on 2026-08-30, the two seams alternated so Cloudflare-side drift hit both arms. `Worker Startup Time` read off each deploy, n=9 each:

| arm           | min | median |    max |  mean |
| ------------- | --: | -----: | -----: | ----: |
| native-brotli |  89 | 108 ms | 117 ms | 107.8 |
| native-zstd   |  92 | 102 ms | 142 ms | 107.8 |

The pooled SD is 13.3 ms, so the 95% interval on the difference of means is about +/-12.3 ms. The node proxy's +10.2 ms sits inside it. The proxy measured a minority of the startup, which is dominated by `new WebAssembly.Module` compiling 12,234,575 bytes. A 10 ms difference in the inflate is invisible against noise wider than the effect.

The claim is that any brotli cost is smaller than this instrument resolves at n=9, against an exact saving of 205,977 bytes. Resolving 10 ms here needs roughly an order of magnitude more deploys, and no decision turns on the answer. Isolate startup is also the rarest of the three paths, because an isolate outlives an object incarnation, which outlives a request.

Measure an inflate on an idle machine. The full vitest gate inflates every arm about 3.5x, which preserves their order and loses their differences.

| Believed                                                                   | Replaced by                                                 | Mechanism accepted                                                                     | Date       |
| -------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------- |
| Brotli inflate "essentially a wash" (arms read under the full vitest gate) | Idle-machine arms, n=25 (node proxy) and n=9 (edge)         | Order holds; the differences need an idle machine and enough deploys                   | undated    |
| +173,884 gzip for `ZEND_VM_KIND=TAILCALL`                                  | +20,549 on the zstd tree, then +27,904 on the brotli bundle | gzip on `.wasm` overstates the cost roughly 8.5x; the wrangler figure is the authority | 2026-08-30 |

### ZEND_VM_KIND=TAILCALL: 10.6% On The Bench, No Detectable Render Effect

Measured 2026-08-30 against long64, in three layers that are not the same workload. Only layer 3 is the product.

**Layer 1, VM-bound synthetic PHP.** `scripts/measure/abi-speed.ts`, n=25 interleaved rounds with the arms rotating which one leads, on node/V8. The blended geometric mean is 0.894x. A control (`--abis=wasm32,wasm32`) read 0.985x on the same machine the same night, so the effect is about 7x the resolution. The result sorts by mechanism: the VM-bound cases move most and the C-library-bound cases do not move.

| case                     |  ratio | what it probes                     |
| ------------------------ | -----: | ---------------------------------- |
| `intmath`                | 0.686x | zend_long arithmetic               |
| `packed`                 | 0.768x | packed array, zval only            |
| `usercall`               | 0.827x | VM dispatch and stack frames       |
| `hashread`               | 0.881x | Bucket lookup                      |
| `preg` / `json` / `sort` | ~1.00x | pcre and C library, VM-independent |
| `compile`                | 1.110x | the binary is 986,294 bytes bigger |

**Layer 3, a real Drupal render.** Local workerd, a unique query per request so `cfw_page` cannot answer, `x-cfw-cache: RENDER` asserted on the responses, n=20 per arm.

| arm        |     min |     p50 |     p95 |
| ---------- | ------: | ------: | ------: |
| long64     | 42.9 ms | 48.0 ms | 61.0 ms |
| vmtailcall | 42.9 ms | 48.0 ms | 60.7 ms |

The p50 and minimum are identical. The minimum is the least noisy statistic and the one a 10% gain moves first.

This instrument is diluted, so the negative is weak. The figure is a curl wall clock. A matched measurement on 2026-08-30 put the RENDER at 23 ms while curl total was ~70 ms on the same request. Local `wrangler dev` HTTP, the front worker and the edge-cache layer make up the rest. A static asset with no PHP costs 4.5-13.1 ms through the same server, so roughly half to two thirds of the timed span is not PHP. A 10% gain on the render portion is ~2 ms on a 48 ms reading against a 42.9-64.9 ms spread, which n=20 cannot resolve. The result is no effect detectable at a diluted instrument, not 0%. The decision not to ship rests on the bundle cost and on the absence of a VM-bound workload, not on a proven render null. Re-running against `/__assemble`'s PHP-side `renderMs`, which reports the render alone, is the test that would separate the two.

**Layer 0, the artifact.** The arms are what their names say. Instruction census over the full disassembly, `wasm-objdump -d` with an awk extraction of the mnemonic column:

| binary     | disassembled lines | `call` | `call_indirect` | `return_call` | `return_call_indirect` |
| ---------- | -----------------: | -----: | --------------: | ------------: | ---------------------: |
| long64     |          3,850,451 | 82,200 |           5,827 |         **0** |                  **0** |
| vmtailcall |          4,256,429 | 87,273 |           6,109 |       **553** |              **1,700** |

The vmtailcall artifact carries 2,253 tail-call instructions that long64 lacks, so the lowering is real. A loose `grep -c` on the mnemonic reads 957, 1,700 or 2,253 depending on whether it matches the operand column and whether `return_call_indirect` counts as a `return_call`. Copy the awk column extraction.

Both binaries are PHP 8.5.2, read from the artifacts with `strings`. Upstream ships TAILCALL interrupt fixes in 8.5.7 and 8.5.8 (upstream release notes, not read from source), so this VM is an early revision. Those fixes are correctness changes, so they do not weaken the layer-3 result. A later patch level is the first thing to change before re-running.

The mechanism is closed and the objective is open. TAILCALL does make the Zend VM faster. A Drupal render is not VM-dispatch-bound; it is bound by pcre, the host bridge and container construction, which are the cases that read 1.00x. Revisit the moment a VM-bound workload exists, such as a long cron computation, a large migration, or PHP arithmetic rather than template assembly. For those, the 31% on `intmath` is real (derived from the 0.686x ratio).

The current cost on the shipping bundle is unmeasured. The figures below are from the brotli bundle of 2026-08-30, which is not the shipping path.

- `ZEND_VM_KIND=TAILCALL` costs +27,904 bytes on the brotli bundle: 2,737.74 KiB against 2,710.49 KiB, re-measured 2026-08-30. The VM dispatches through tail calls (2,253 `return_call`, 1,700 `return_call_indirect`). It is 10.6% faster on VM-bound synthetic PHP and no detectable change on a Drupal render. Not shipped.
- `ZEND_VM_KIND=SWITCH` costs +129,760 gzipped bytes. This is a gzip figure on a `.wasm`, not a bundle figure, and it has not been re-measured. Treat it as suspect until it is.
- PHP 8.4 costs 49,220 more compressed bytes than 8.5 while being 357,323 smaller raw. Its data section is larger and less compressible (0.370 against 0.331); the code sections compress identically.
- Price a size proposal from the frame the build actually uses. The authority is what `wrangler deploy` prints, not a `gzip` figure on a `.wasm`.
- The glue's export trampolines are a measured saving, not part of the build. Emscripten emits one self-rebinding wrapper per wasm export: 2,466 of them, 472,712 raw bytes. Only `_main` is read back by the glue. `scripts/measure/glue-exports.ts` replaces the rest with one lazy binder installed in `receiveInstance`, measured at 47,093 gz. The script is not referenced by the build, `hydrate` or `release` paths.
- The largest untaken lever is the embedded PHP in the `String.raw` blocks in `src/drupal/*-php.ts` and three of the probes (removed 2026-12-26). `rg -o 'String\.raw' src | wc -l` counts the blocks and `rg -l 'String\.raw' src` names the files; both move with the tree, so run them rather than trust a figure here. Two routes were priced on `wrangler deploy --dry-run` in 2026-08: stripping comment lines at build time, and moving the source to the asset layer, which saved more. Both deltas were measured against an older tree, so re-run the dry-run before quoting either. Neither is in the build: no comment stripper exists in `scripts/build` or `src/drupal`. The stripper has a hazard. A `//` inside a PHP string is a URL, not a comment, so any stripper must be line-anchored and gated on `php -l`.
- Static assets already carry what they can, and executables cannot join them. At request time `new WebAssembly.Module()` and `WebAssembly.compile()` answer `Wasm code generation disallowed by embedder`. At module scope, async I/O answers `Disallowed operation called within global scope`. No moment exists where fetched bytes and wasm codegen are both permitted, so the interpreter cannot live outside the bundle. `assets/driver.json` (1,070,330 bytes, file size read 2026-12-17), `prefill.json`, `drupal-pf/` and `drupal-sql/` already sit in the assets directory. Asset requests are free and unlimited but spend one of the 50 subrequests a free request gets.

`bunx wrangler deploy --dry-run --outdir=<tmp>` proves an entrypoint and its binary alias resolve without deploying.

### Worker Startup

| limit                  | value                                                      |
| ---------------------- | ---------------------------------------------------------- |
| global-scope CPU       | **1 second**                                               |
| global-scope memory    | **128 MB**                                                 |
| what exceeding it does | rejects the DEPLOY with error 10021, not a runtime failure |

Startup for the shipping config is 33 ms for the whole worker, of which the interpreter seam is 5 ms (n=5, 4/5/5/6/7 ms, deployed free worker importing the seam and nothing else). A raw `CompiledWasm` import performs no runtime codegen.

| Believed                                           | Replaced by                    | Mechanism accepted                            | Date                 |
| -------------------------------------------------- | ------------------------------ | --------------------------------------------- | -------------------- |
| 104.0 ms worker startup (brotli seam)              | 33 ms, seam 5 ms (n=5)         | Raw `CompiledWasm` import; no runtime codegen | 2026-08-30 frame era |
| zstd-through-wasm path at 233-246 ms               | Removed from the shipping path | Raw import                                    | frame era            |
| 400 ms global-scope CPU                            | 1 second                       | Platform change                               | 2025-10-10           |
| 106 ms startup (compressed frame, per Bundle Size) | 5 ms seam                      | Raw import                                    | frame era            |

#### Module-Scope Boot Costs About 96 ms

Booting the interpreter at module scope is a deploy-time question, not a runtime one. The ceiling is checked at deploy: exceeding it rejects the upload with error 10021.

The probe `cfw-startup-boot` on the free account ran two arms that differ by one boolean. Uploads were byte-identical at 13,611.11 KiB. `Worker Startup Time` is read off each deploy (2026-09-23):

| module-scope boot | Worker Startup Time |
| ----------------- | ------------------- |
| off               | 2, 2, 2, 2 ms       |
| on                | 91, 91, 106, 125 ms |

Booting at module scope costs about 96 ms of the 1,000 ms budget, and the deploy is accepted every time. The terminating observation is a file PHP wrote and the handler read back through `FS`: `8.5.2|27`, so PHP 8.5.2 with 27 extensions ran. `Date.now()` around the boot reads 0 ms in both arms (the frozen clock), so the upload meter is the instrument that answers this.

Three things the run established that were not the question:

- `setTimeout` and random generation are disallowed at global scope, not only `fetch`. The probe's own hang guard tripped it, and the error names all three.
- The tuned glue is built `ENVIRONMENT=worker` and reads `self.location.href`. Workerd has no `location` at module scope, so a boot there needs a shim. Whether request scope has one is not isolated, because the shim is installed at module scope in every arm.
- `PhpBase` is required. A direct emscripten factory call reaches `pib_run` without `pib_storage_init` and without `/preload`, and dies as `RuntimeError: null function`. Running the identical code at request time failed the same way, which is what identified the harness bug.

What this does not establish: Drupal's bootstrap is the rest of the cold path and cannot run at module scope at any price. It needs the pack, the pack arrives by `env.ASSETS.fetch()`, `env` is not a module-scope value, and `fetch` is a disallowed operation at global scope.

The 96 ms is not comparable to the edge's "interpreter up" figure. `/php` on a cold object reads 415 / 446 / 490 / 523 / 752 ms of cpuTime, median 490 ms (n=5, free account, 2026-09-23). That matches the ladder's published 402 / 484 / 695 ms, so the published figure reproduces. The gap to 96 ms is the Durable Object invocation plus the lazy mount, which fetches pack blobs (`fetchMs` 32-242 across the same run). About 390 ms of the cold path is therefore mount rather than interpreter (derived). The mount is the part that cannot move to module scope, so the 96 ms is not a cold-boot saving.

#### Module Scope Is Per Isolate

Module scope is shared by every object that lands in the same isolate. Per-object placement is refuted, and the refuting probe is in the table below.

| Believed                                                                                            | Replaced by                                                                                                                                                                                                 | Mechanism accepted                                                                                                                                                 | Date    |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| Module scope is per object (`cfw-tenancy`, six named objects, two calls each, no shared state seen) | `burrow-par-probe`: 907 Durable Object invocations across 171 isolates; 32-40 isolates hosted more than one distinct object, and 7 hosted two live objects interleaved, reading the same module-level state | Module scope is per isolate. Cloudflare's documentation states that one isolate can host multiple Durable Objects of the same class, sharing that isolate's memory | undated |

Six objects driven twice did not land two in one isolate. Placement needs a sample large enough to hit a collision; a negative over a handful of samples is not a property.

Three constraints follow:

- Module scope is shared between tenants, so nothing tenant-specific lives there. A module-scope PHP interpreter would be shared by every object in that isolate, `$GLOBALS` included, which is a cross-tenant leak.
- `ctx.abort()` does not clear module state (measured by the same probe), so a poisoned module-scope interpreter survives the one reset the object has.
- The front worker evaluates module scope too and reported `interpreterBooted: true` for an interpreter it never uses. Anything expensive there is guarded to the object. Module-scope linear memory is not reclaimable by `recycleIfOversized()`.

`Date.now()` returns 0 at module scope, so an identity minted there is the same on every isolate. Mint it lazily on the first request.

#### A Deploy-Time Snapshot Is the Surviving Mechanism, and It Is Not Exposed

Cloudflare's Python Workers snapshot the Worker's wasm linear memory at deploy time, after running the entrypoint and everything it imports at top level, and ship that snapshot beside the code. The published figure is 10 s of init becoming 1 s (Cloudflare's Python Workers documentation, not read in full here). That init is an order of magnitude past the 1,000 ms global-scope ceiling, so the snapshot path does not score against that ceiling the way module-scope execution does.

Applied here, the snapshot would capture a booted interpreter. The prize is smaller than the 45% it first looks like. The `cfw-bootphase` ladder puts generic execution state at 466 of 1,036 ms, which bounds a two-level bootstrap at 45%. A snapshot can only capture what module scope can reach, and module scope cannot reach the pack. The interpreter boot is about 96 ms of that 466 ms, so a snapshot of what runs there today is worth about 9% of a cold render. Closing the gap means the pack arrives as a bundled import rather than through `env.ASSETS.fetch()`. That change is not scored. Either way the regeneration ceiling moves about 1%, for the reason under Boot work is saturated.

The documentation covers Python Workers only. Nothing states the mechanism is reachable from a Worker that is not one, and a secondary summary asserting wider use is an inference with no test behind it. The mechanism is unavailable. The objective stays open, and the thing to watch for is a configuration surface on the snapshot.

Pre-warming as an objective is not closed by this. Booting at startup is refused by the numbers above. Keeping an object that has already booted resident is a different mechanism with a different meter, and it works. On a deployed worker, an object re-armed every 8 s kept one incarnation across 71 consecutive alarms while holding a 32 MB allocation. At 12, 20, 30 and 45 s the constructor ran again on every probe. See Warming and the 10-Second Threshold.

#### Heap Peak Readings

The shipping `php8.5.tuned.wasm` declares 1,024 pages. The idle boot reading of 83,886,080 bytes (80.00 MiB) on `growth/ladder.ts` is recorded against the 1,280-page binary, and its worst case across the three real workloads is 92.69 MiB. No idle reading on the 1,024-page binary is recorded (see open items).

| Believed                              | Replaced by                                                                | Mechanism accepted                                              | Date    |
| ------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------- | ------- |
| Heap peaks near 115 MB against 128 MB | 83,886,080 bytes idle (80.00 MiB), 1,280-page binary; 92.69 MiB worst case | The 115 MB reading was on a binary that is not the shipping one | undated |

The Memory section gives `INITIAL_MEMORY` as 100,663,296 bytes. That figure belongs to the 96 MiB-initial binary and is correct for it.

The ceiling is a deploy-time check, so exceeding it fails the upload, not the request. That distinction separates booting at module scope from a snapshot taken at deploy.

### Requests That Never Reach the Worker

Two paths cost nothing against the 100,000/day serving ceiling:

- **Static assets.** `run_worker_first` defaults to `false`, and `wrangler.jsonc` does not set it (`assets.directory` is `./assets`). A request matching a file in the assets directory is served without invoking the Worker and is billed at zero. The serving ceiling is therefore about 100,000 page views, not 100,000 divided by the asset count (derived from the default).
- **A hostname not routed to the Worker.** An R2 custom domain is this case.

The 100,000/day cap did not refuse. Driven 2026-09-25 on the free account: 95,000 asset requests, about 7,300 worker requests, 4,765 requests making 20 service-binding hops each, then 100,000 plain worker requests as the positive control. Analytics counted 209,512 invocations that day and nothing was refused, including a probe every 20 s for 30 minutes after. A hop is its own invocation in `workersInvocationsAdaptive` (94,540 of them, `clientDisconnected` because the caller does not read the body). An asset request does not appear there at all. Whether an asset or a binding hop counts toward the cap is unmeasured. The serving ceiling the envelope scores against is the published figure, not one observed as a refusal.

A zone Cache Rule is not one of these paths. A Worker route runs the Worker before the cache is consulted. The Workers Caching feature skips the Worker on a hit but bills the request anyway, and its cache key omits the host. For a host serving many sites at `/`, that is a cross-tenant leak rather than a saving. `tests/node/cache/partition.spec.ts` refuses it in a shipping config.

## Measured Costs

### Headline Measurements

The Drupal build ships PHP 8.5 with every extension Drupal requires and none dropped. The worker bundle is 17,003,366 of 67,108,864 bytes uncompressed (25.3%) on 2026-09-29, measured by `bun run release:check`.

The interpreter ships as a raw `CompiledWasm` import. The platform compiles it ahead of upload, so startup does no decompression and no runtime codegen. The ceiling is 64 MiB uncompressed. No zstd module is on the runtime path (`src/runtime` has none).

| Figure                                               | Value                                                                                                                                                        | Instrument                                                                      | Environment             | n and spread            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------- | ----------------------- |
| Worker bundle, uncompressed                          | **17,003,366** of 67,108,864 (25.3%) on 2026-09-29                                                                                                           | `bun run release:check`                                                         | Not stated              | Not stated              |
| PHP 8.5, `long64` variant                            | **2,671,745** bytes as a zstd frame; 12,234,575 raw (2026-08-30, line 819; `interp.lock.json` holds 14,046,743 raw and 2,894,570 packed for the current pin) | `interp.lock.json`                                                              | Not stated              | Not stated              |
| Isolate startup                                      | **5 ms** median of a 1,000 ms budget                                                                                                                         | Cloudflare `Worker Startup Time`                                                | Deployed                | n=4                     |
| Startup billed to a request                          | **0-1 ms**; it is not billed                                                                                                                                 | edge `cpuTime`                                                                  | Deployed, cold isolates | 3 cold isolates         |
| Cold boot                                            | **1,264 ms** (1,113-1,343), heap image off, which is the shipping default                                                                                    | edge `cpuTime`                                                                  | Deployed                | n=4, 1,113-1,343        |
| Cold boot from a stored heap image                   | **1,912 ms** (1,561-2,020), so a restore costs ~648 ms                                                                                                       | edge `cpuTime`, two deployed arms                                               | Deployed                | n=5, 1,561-2,020        |
| Cold boot, object held resident                      | **0 ms**; an 8 s alarm re-arm keeps one incarnation                                                                                                          | 71 consecutive alarms, deployed                                                 | Deployed                | n=71 consecutive alarms |
| Share of requests meeting a cold boot                | **not yet read**; `coldOfTraffic` in `src/ops/cold/encounter.ts`                                                                                             | `/serve-stats`, per site                                                        | Deployed, per site      | Not read                |
| Full uncached render, both bins emptied              | **2,127 ms** (1,982-2,579)                                                                                                                                   | edge `cpuTime`                                                                  | Deployed paid worker    | n=10, 1,982-2,579       |
| Authenticated page, RENDER path                      | **208 ms p50**, the render path's figure rather than the median                                                                                              | see the mixture in The Warm Authenticated Render, Measured on a Deployed Worker | Not stated              | Not stated              |
| Serving ceiling, free                                | **3.0M visits/month**, saturated at 1.00x                                                                                                                    | model over measured meters                                                      | Model, free plan        | Not stated              |
| Regeneration ceiling, free                           | **50,916 renders/day** at the shipping default, **10,866** with `MEMORY_CACHE_BINS=none`; the same on the alarm chain and the fill window                    | rows written on both arms; modelled before packed storage                       | Model, free plan        | Not stated              |
| Wasm penalty against native PHP                      | **3.57x** warm, **3.94x** cold                                                                                                                               | local, ratio only                                                               | One machine             | Not stated              |
| Re-render against a real VPS, tag-invalidated page   | **30 ms against 24 ms**, 1.21x, server clocks, n=25                                                                                                          | `docker/vps.yml`, same machine                                                  | Same machine, both arms | n=25                    |
| Re-render against a real VPS, dynamic page cache hit | **22 ms against 24 ms**                                                                                                                                      | the shape a save leaves on every page it did not invalidate                     | Not stated              | Not stated              |
| Anonymous cached against the same VPS                | **2 ms p50 / 4 ms p95** against 3 / 49                                                                                                                       | same rig                                                                        | Same rig                | Not stated              |

The bundle figure moves whenever `src/` does. Run the command rather than carrying a number.

#### Superseded Figures

| Figure believed                                                                      | Replacing measurement                                                              | Mechanism now accepted                                          | Date       |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------- |
| Isolate startup of 106 ms                                                            | 5 ms median (n=4) of a 1,000 ms budget                                             | Not stated in the source                                        | Not stated |
| A compressed size limit governed the bundle, and the zstd frame was the shipped form | The platform removed the compressed size limit; the ceiling is 64 MiB uncompressed | The raw `CompiledWasm` import needs no decompression at startup | 2026-09-04 |

### First Paint

First paint is the figure a visitor feels, and it is the one this project tunes for. Work that runs
after the paint matters when it takes minutes.

Stock Drupal on a throwaway paid deploy, driven by Chromium on paisley-park, 2026-12-26, one run.
Times are first contentful paint from navigation start, in ms. Each anonymous sample used a new
browser context, so its CSS and JavaScript were not cached.

| what the visitor did                           |   n | median |        range |
| ---------------------------------------------- | --: | -----: | -----------: |
| anonymous, page not yet rendered               |   5 |    440 |   428 to 868 |
| anonymous, same page again                     |   4 |    316 |   260 to 400 |
| signed in, first view of a page                |  10 |    608 |   496 to 904 |
| signed in, second view (`PRIVATE`)             |  10 |    222 |   164 to 432 |
| save a new node, click to paint of the landing |  10 |    838 | 580 to 1,960 |
| save an edit, click to paint of the landing    |  10 |    648 | 544 to 1,712 |
| first request after the claim (cold start)     |   1 |  5,876 |              |

The two anonymous rows leave out samples that stalled in the test box's resolver. Each had 10
samples, in two groups about 1 s apart. A second pass of 24 samples recorded the connection phases:
the slow ones spent 1,020 to 1,064 ms in DNS lookup against 12 to 21 ms for the rest, on `HIT`,
`MEM` and `EDGE` answers alike. With all samples in, the medians were 986 and 1,218 ms. The first
pass did not record the phases, so the exclusion rests on the second.

LCP equalled FCP except on signed-in first views (median 792). Two views after three idle minutes
took 528 and 940 ms; whether the object had been evicted was not checked. Replica lanes were off and
the site was nearly empty. A heavier distribution such as Varbase has no first-paint figure yet.

### Boot

Boot is one synchronous `php._run()`, and nothing cuts it into slices. A boot needs either a JSPI build or a permanently warm object. The shipping configuration uses the warm object; see Warming and the 10-Second Threshold.

#### Why a Boot Cannot Be Split

`_run()` enters wasm, and the wasm stack runs to completion. A module compiled with `ASYNCIFY=0` has no suspension point, so a cursor has nothing to resume from. The JavaScript event loop cannot interrupt a synchronous wasm call, and PHP has no yield primitive the host can reach. The migration, `updb` and the cron chain divide cleanly because the host does the dividing: each unit is a separate `_run()` with its state in SQL between them. A boot has no such seam, because the thing being built is the in-memory state.

Two mechanisms would add a seam: JSPI, which compiles in real suspension points, and Asyncify, which instruments the call stack. The two sections below record why neither ships.

#### JSPI Is Closed

A survey found that zero of 62 modules need a JSPI suspension point. The closure rested on two refusals. The second one does not hold. The closure said `WITH_OPENSSL=0` left PHP unable to verify an RS256 `id_token`, even when handed one synchronously. `src/site/shims/openssl-fix.ts` bridges `openssl_sign()`, `openssl_verify()` and `openssl_pkey_get_public()` over `node:crypto`, all synchronous, so PHP can take a JWKS entry and check a token (the PHP side is `src/site/php/openssl/fix.php`).

The remaining refusals stand. Billed duration is wall clock. A suspension trips two hibernation disqualifiers. One object per site means a suspended render stalls every other request to that site. A warm object removes the need for a seam instead of adding one, which is why it is the shipped answer.

The lazy mount was once named as the decisive blocker. That frame is wrong.

| Believed                                                                           | Measured replacement                                                                                                                                                                                                                                                                                                                                                                      | Accepted mechanism                                                                                                                    | Date      |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| The lazy mount puts a JS frame under the PHP stack that JSPI cannot suspend across | `materialise()` is a leaf (fflate and an assignment, nothing that re-enters wasm). The frame that threw `SuspendError: trying to suspend JS frames` was emscripten's default SjLj rewriting each call out of a `setjmp` function into an `invoke_*` JS trampoline. `pib_run` opens a `zend_try`, and every `pib_run` died on a plain `-sJSPI` build, including `<?php echo PHP_VERSION;`. | `-sSUPPORT_LONGJMP=wasm` routes longjmp through wasm exception handling and adds no JS frame. `vendor/static-jspisjlj` is that build. | not dated |

The refcounted mask seam is `cartridge/src/mask.ts` in the sibling `cartridge` repository. It is wired at six call sites and pinned by its own spec. Only `zend_wasm_slice_raise` is unbuilt, and it costs latency, not correctness.

#### Asyncify Is Refused

The bundle-size argument fell with the compressed size limit on 2026-09-04. The tree is 20.2% of a 64 MiB ceiling and could absorb the growth. The refusal rests on per-call cost instead.

`-sJSPI` aliases to `ASYNCIFY=2`, native stack switching with no Binaryen instrumentation. It measures -0.35% on the bundle across phasm's three arms. `ASYNCIFY=1` is the instrumented transform. Emscripten's benchmark suite puts it at roughly +50% size and speed, with SQLite as the named 5x outlier because of its interpreter-like function. PHP has that shape with a bigger interpreter. The flag that makes Asyncify cheap, `ASYNCIFY_IGNORE_INDIRECT`, is unsound here: this build is `ZEND_VM_KIND_CALL` with no global registers, so every opcode dispatches through `opline->handler` as an indirect call. The figure of ~42%, quoted in eight places in this repository, was never measured on this configuration. No `ASYNCIFY=1` arm has been built here.

The objective stands: a PHP request obtains an answer that must arrive before the request finishes. The mechanism to reach for is JSPI, not Asyncify. Asyncify stays closed on the refusals above until a named site with a Tier C need exists.

#### Zend Fibers Are Not an Alternative

On the shipping 8.5 binary the `Fiber` class exists and is fully declared, but `->start()` aborts the runtime with `Aborted(missing function: getcontext)`. php-src's ucontext branch calls `getcontext`, `makecontext` and `swapcontext`. Emscripten implements none of the three, and the glue's abort-stub list is exactly those. `vendor/static-jspisjlj` carries the same list, so a JSPI build does not supply them either. `-sSUPPORT_LONGJMP=wasm` cannot supply them: it unwinds in one direction, and `swapcontext` needs two. Emscripten's `fiber.h` says a fiber build must link Asyncify, so a fiber backend means adopting the transform refused above.

The premise holds for generators, not fibers. A generator copies `execute_data` and the VM stack to the heap. A fiber switches a real C stack. `FIBER_SHIM` and `PhpWasmSyncFiber` are defined in `src/site/shims/fiber-shim.ts` and imported by `src/drupal/php/site.ts`. `scripts/drupal/patch.mjs` rewrites Drupal core's five `new \Fiber(` sites onto `PhpWasmSyncFiber`, so the shipping tree carries no core fiber use.

#### The Zend Park

A Zend VM continuation survives its gate. Measured 2026-09-08 on local PHP 8.5.7 built with `phpize`, using a 200-line extension, with zero php-src changes and no wasm toolchain.

The park inverts the order the other mechanisms assume. JSPI keeps the wasm stack alive across the external operation, fibers keep a native C stack, and speculative replay keeps the request's effects. The park freezes `execute_data` and the VM stack, which are already heap-backed. It `longjmp`s out of `pib_run`, returns PENDING to the host, performs the I/O, and re-enters `execute_ex()` at the saved opline. The wasm stack is destroyed at the park. The Zend state is the continuation.

A four-deep PHP chain parked at an internal call resumed correctly after `longjmp` destroyed every C frame from `execute_ex` down. It crossed an open `zend_try`, which is `pib_run`'s own shape. Every layer's locals were intact, and the host stayed healthy. This works because the build is `ZEND_VM_KIND_CALL`. `ZEND_DO_FCALL`'s PHP-to-PHP branch takes `ZEND_VM_ENTER_EX()`, a tagged opline pointer that the dispatch loop consumes, not a C recursion. An arbitrarily deep pure-PHP chain is one C frame. `SAVE_OPLINE()` writes `EX(opline)` before each handler runs, and `execute_ex` opens with `LOAD_OPLINE()`.

#### The Park Failure Boundary

What cannot survive a park is the C locals of an internal function that called userland and is waiting to resume. A park under `array_map`, `usort` or `iterator_to_array` returns `NULL` silently, with no error and no exception. Nested plain PHP, a discarded result, `try`/`finally` and `foreach` over an `Iterator` all resume correctly. The predicate walks `prev_execute_data` and refuses when any frame between the park and the host's VM entry is `ZEND_INTERNAL_FUNCTION`, which turns the silent case into a refusal. The Fibers RFC names `array_map` as the reason a general language feature needs a C stack. The park needs three call sites instead of a general feature.

`call_user_func_array` leaves no frame when the compiler resolves the name, because it compiles to `ZEND_INIT_USER_CALL`. In a namespaced file the call compiles to `ZEND_INIT_NS_FCALL_BY_NAME`, which resolves at runtime and leaves a frame. All of Drupal is namespaced. `park_flatten()` in `ext/cfwpark` splices that frame out of the parked chain. `array_map` and `usort` still refuse.

#### Trapped Call Sites Measure Clean

All three blocking call sites read clean. PHPMailer's `stream_socket_client` sits at depth 7 with `internal_below_top` 0. Guzzle's `curl_exec` sits at depth 15 through twelve middleware closures and also reads 0. Predis, installed into a scratch directory rather than the packed tree, reads 0 at every call site. The predicate refuses nothing these three libraries do.

Guzzle's `CURLOPT_HEADERFUNCTION` and `CURLOPT_WRITEFUNCTION` callbacks are userland frames inside libcurl's C frame. They read 1, so a park there throws instead of returning a wrong answer. The transport call site above them reads 0, so the refusal guards a site the design does not use.

Count-and-continue against the GreenMail and Keycloak containers pinned in `docker/compose.yml` shows the real cost. PHPMailer delivered a message on port 3025. Guzzle took a 200 carrying an `id_token` from Keycloak on port 8081. Predis drove the rig's Redis.

| operation                                          | parks | network trips |
| -------------------------------------------------- | ----- | ------------- |
| redis MGET of 20, one command                      | 21    | **1**         |
| redis, a 9-bin render at one `getMultiple` per bin | 189   | **9**         |
| one PHPMailer `->send()`                           | 57    | **13**        |

Only the first read after a write batch waits for the wire. The reads after it come out of bytes the host already holds, so they cost a resume, and a transport that buffers need not park for them at all. The general rule needs no protocol knowledge. A write is buffered and flushed with the next answer-requiring call, and only a read that finds an empty buffer parks. That takes PHPMailer's 57 trapped calls to 13 and `drupal/redis` to 9 per render, the same order as SMTP. A cache backend was expected to park once per request. At one `getMultiple` per bin, it parks once per bin.

#### Module Routing Follows Park Reach

Trip counts do not set the build order. Ranked by trips, `openid_connect` (3), `smtp` (13) and `redis` (9) come out backwards, because the park reaches only one of the three.

- `openid_connect` cannot park through Guzzle's own transport. The shipping interpreter has no curl, so Guzzle selects its `StreamHandler`, and the call goes through a userland stream wrapper that PHP invokes from inside the internal `fopen`. A park under that frame is refused, because `fopen`'s C locals cannot survive the `longjmp`. `Drupal\drupflare\Http\ParkFetchHandler` replaces the transport and yields from plain userland. Measured 2026-09-08 against the rig Keycloak: 2 parks per login, the token POST and the userinfo GET, with `authmap` written and a session opened.
- `smtp` never needed a park. `MailManager::mail()` returns a bool and nothing in a render waits for delivery, so the send is deferrable by construction. `CfwMail` hands `smtp.settings` to the host transport, and the module's socket never runs. Its 13 trips are real, and JavaScript spends them after the response.
- `redis` is the whole customer. A cache get has to answer inside the request that asked, which is the one shape no deferred tier serves. Predis speaks RESP over `stream_socket_client`, which a park suspends under.

`src/ops/catalog.ts` keeps `blocking-outbound` and `blocking-socket` as two capabilities, and both are shipped true. The park serves `blocking-socket`. `ParkFetchHandler` serves `blocking-outbound`. One flag would have said the runtime can make a blocking HTTP call because it can make a blocking socket one.

#### Park Delivery and Rig Traps

The park delivers on the long64 build, measured 2026-09-08 against the rig's Redis. PHP opens a socket, writes and reads twice, and receives `+OK|+PONG`. That takes five parks. Each park is performed in JavaScript on a following invocation and resumed into the same PHP chain. A real Drupal render with the traps armed reports `done`, and that check runs before anything is armed. The render goes through `cfw_park_run`, which is `zend_eval_string` rather than a script.

Two extension defects failed silently, and both are fixed. `cfw_park_resume` did not re-arm, so every trip after the first ran the real function down the refusal path. The safety predicate's floor was a frame belonging to the invocation that started the chain, so on resume the walk went past the parked chain into reused VM stack memory. That read first as a refusal and then as `RuntimeError: memory access out of bounds`. A resumed chain relinks its root to the resuming frame, as `zend_generator_resume` does.

Two rig traps produce a wrong trip count, and each reads like a number from an operation that did not run. PHPMailer's validator rejects `drupflare@localhost` for having no dot in the domain, so the send never connects and reads 0 parks. The rig's Redis runs `--requirepass testpass`, so without the password every command answers `NOAUTH`, which reads one park per operation. A live `PING` is the control. `fwrite` and `fread` also serve local streams, and Guzzle writes each response body to a `php://temp`, so the counter reads each stream's `ops->label` and counts only `*socket*`.

The gate runs on wasm as well as native. `EG(vm_stack)`, `EG(current_execute_data)` and the opline behave the same when longjmp is emscripten's rather than the platform's, and the output is byte-identical. Measured 2026-09-08 on a PHP built for wasm:

| check                        | native                                                           | wasm                    |
| ---------------------------- | ---------------------------------------------------------------- | ----------------------- |
| the C, D and E assertion set | 16 passed, 0 failed                                              | **16 passed, 0 failed** |
| gate frame walk              | `depth=8 zend_call_top=2 internal_frames=2 internal_below_top=1` | identical               |
| gate result                  | `L1(10,L2(20,L3(30,conn-local-A\|ANSWER-FROM-HOST)))`            | identical               |
| host after the park          | `array_map: 3,6,9` / `closure+sort: 1,3,5,9`                     | identical               |

The wasm arm needs no phasm session. `--disable-all` against a native arm64 emsdk builds a wasm PHP in about 45 minutes and 503 objects, where phasm compiles PHP and every dependency from source. The arm builds php-src 8.5.11-dev with `ext/zendpark` linked statically, using `bison >= 3.0` and `re2c` from brew, because Apple's bison is 2.3.

Five build defects each present as something else. `php_<ext>.h` must exist before configure, because `PHP_NEW_EXTENSION` emits its include only when it finds the header then, and without it the static link fails on an undeclared `phpext_zendpark_ptr`. The CLI link rule reads `EXTRA_LDFLAGS_PROGRAM`, not `EXTRA_LDFLAGS`. `-sSUPPORT_LONGJMP=wasm` must be set at compile time as well as at link time, or the link asserts that `invoke_` functions are exported while exceptions and longjmp are disabled. `-sNODERAWFS=1` leaves `php://stdin` with no backing node, so `cli_register_file_handles` dies in `fstat` before any PHP runs. Emscripten marks `getcontext`, `makecontext` and `swapcontext` unsupported, a hard link error whatever `ERROR_ON_UNDEFINED_SYMBOLS` says. That is a second, independent confirmation of the fiber result, at link time from `Zend/zend_fibers.o` instead of at runtime from an abort stub.

The arm does not carry the shipping configuration in four respects: emsdk 6.0.6 against the shipping 3.1.68, wasm32 (`PHP_INT_SIZE=4`) against the shipping long64, emscripten's default SjLj rather than `-sSUPPORT_LONGJMP=wasm`, and the CLI SAPI rather than `pib_run`. The lowering is controlled, because the first probe measured both SjLj arms identical on the unwind.

#### Park Duration Meter

The duration meter is unsettled. The mechanism is not in question. The refusals that closed JSPI apply to a park unchanged: billed duration is wall clock, a park trips two hibernation disqualifiers, one object per site means a parked render stalls the site, and a parked continuation dies silently between 6 and 10 s idle.

A park has two billing phases, and they differ. While parked, the request is in flight, so the object is not idle and the meter is the wall clock of the I/O, `trips x RTT`. After the answer is delivered, the object is idle and `idleBilledSeconds()` applies (`src/ops/hibernation.ts`). A park that closed its socket leaves nothing open, so `hibernationEligible()` passes and the cost is 0. A park that leaks a socket is refused on `outboundSocket` for `min(held, 900) + 70` seconds. The `finally` discipline asserted in `tests/integration/fill/hibernation-lifecycle.spec.ts` decides which case applies, and a leaked socket costs more than every trip count above.

Per module, `openid_connect` spends 2 x RTT on one request per session, over a stateless `fetch()`. `smtp` spends 13 x RTT on an alarm, not a visitor request, because Drupal's mail queue defers it. `redis` spends 9 x RTT on every render that misses the page cache, so RTT multiplies there.

#### Round-Trip Time

Measured 2026-09-08 on a throwaway free worker whose Durable Object made N sequential `fetch()` calls. The calls are sequential because a park cannot pipeline: the PHP chain is frozen until its answer arrives, so N trips are N round trips. `Date.now()` is the right instrument for this measurement because the clock is frozen across synchronous PHP and advances on I/O completion.

| target                                                            | n   | min | median    | max |
| ----------------------------------------------------------------- | --- | --- | --------- | --- |
| Cloudflare's own edge, the floor a colo-local service approaches  | 12  | 0   | **1 ms**  | 1   |
| a real IdP discovery document, the shape `openid_connect` fetches | 12  | 34  | **53 ms** | 65  |

So `openid_connect` costs **106 ms** of billed wall clock against a real IdP, once per session, beside a login render that already spends 400-500 ms of CPU. `smtp` costs 689 ms on an alarm. `redis` costs 9 ms per render against a same-region Redis and 477 ms per render against a distant one. Its cost depends on the customer's placement. The park does not decide that and cannot; the condition is measurable per site.

Two limits apply to the colo row, which is the flattering one. It is measured against Cloudflare's own edge rather than any real customer Redis, so it is a floor, not a prediction. A 1 ms median sits at the meter's granularity, so it reads as at or below 1 ms.

The 106 ms is the provider's latency, not this project's overhead. A VPS running the same module makes the same two trips to the same provider and pays the same 53 ms each, so `openid_connect` on nginx plus PHP-FPM is no faster. A park adds a VM re-entry per trip, not an interpreter boot, because the executor persists across `_run()` and a resume re-enters `execute_ex()` at a saved opline. That re-entry cost is unmeasured as an absolute and bounded well below 53 ms.

The 106 ms figure is the module's own client. That client fetches neither a discovery document nor a JWKS. Its endpoints are configured on the client entity, and `OpenIDConnect::parseToken()` decodes the id_token without verifying it. The host's `/oidc` route verifies, and it pays discovery plus JWKS on top. Of that route's three trips, only one is per login, because discovery and JWKS are per provider and static.

Proposed, not built: cache both, which takes the route to one trip, about 53 ms. Discovery needs no new fetch. The Access page's Configure form already retrieves and renders the provider's discovery document at configure time, so persisting it there would remove the trip from every login after the first. JWKS would cache with a `kid`-miss refresh, so a key rotation costs one extra trip on one login.

One trip is the floor. The authorization code is single-use and short-lived, so nothing can be precomputed. There is no partial answer to render, which is why this is the one module with no deferred fallback. A park cannot parallelize, because the chain is frozen until its answer arrives, so trip count is the only lever. The module's second trip is its userinfo GET. It is per subject and not cacheable. `usesUserInfo()` is false for a client configured with no userinfo endpoint, which removes that trip and trusts the id_token's claims alone. Below 53 ms is the provider's placement. The same probe read 1 ms to Cloudflare's own edge, so a well-placed IdP lands far under the public-IdP figure with no change here.

#### The Executor Survives `_run()`

`pib_run` performs no `php_request_startup` or `php_request_shutdown` cycle. `$GLOBALS` persists, a class declared in run 1 exists in run 2, and a `register_shutdown_function` registered in run 1 never fires. A generator parked in `$GLOBALS` was suspended across a `_run()` boundary, resumed on a following invocation with a host-supplied value, and run to completion on a third. That is a working suspension primitive in this interpreter. It is bounded by the coloring problem: `yield` suspends only its own frame, so it serves code written for it and cannot retrofit Predis, Guzzle or Drupal's renderer.

A parked continuation lives in linear memory, so `recycleIfOversized()` (`src/do/recycle.ts`) destroys one silently. Anything built on a parked continuation needs a terminating observation rather than a bound. The `/user/password` case records why.

#### Exit and Die

The pin is built with `PIB_RUN_EXIT=1`, per the comment in `tests/node/interp/exit-lifecycle.spec.ts`. `pib_run` clears a pending exit, the instance answers the next run, and shutdown functions, output-buffer callbacks and `header_register_callback` fire. A finally block, a destructor and a catch of `Throwable` do not run.

The harness echo is still skipped. `cfw_reply_arm()` (`src/site/php/exit-reply.php`) registers a shutdown function instead, and the render fragment returns its reply from there. The reply carries the status, headers and cookies from PHP's header state, and the body from what PHP printed, flushed through its own output buffers first. A function registered during shutdown runs after every other shutdown function, so the hook only queues the printing function.

Shutdown order, buffer callbacks, header state across runs, fatals (no shutdown functions run; return code 1) and a shutdown function that itself exits were each probed on the pin before the design was fixed. Tested on the pin: 38 node cases, including 20 consecutive exits, each answered and followed by a normal run, with 0 empty replies. In the worker, a served page that exits returns its status (202), header, cookie and body as PHP set them, and Drupal's uncaught-exception handler prints its 500 page and exits. A build without the fix still takes the dead-instance drop path.

A live instance across exits carries state two ways, and both are closed. A fatal inside an armed render leaves its reply queued, so the host disarms after any run that returns non-zero. It does not disarm at every run start, because a parked request resumes in a following run and still needs its reply. Drupal's shutdown queue (lock release, `Database::commitAllOnShutdown`, batch and module callbacks) drains only on a normal finish and is skipped for a 5xx, so the render empties that queue at the start of each run. Callbacks registered with PHP's own `register_shutdown_function` cannot be cleared from PHP and still fire at the next exit. The render path registers the logger's fatal handler, Guzzle's task queue and Symfony's error handler once per interpreter, so none of those is per request. A contrib module could register one per request. Clearing them needs `pib_run` to call `php_free_shutdown_functions()` at run start, except while a parked request is pending. A test marked as expected to fail turns green when that lands.

Only the page render answers an exit. The shell harvest, the fragment renders, `drupal/request.php` and WordPress still answer "no JSON in output".

#### Boot Cost by Phase

The phase ladder below is a different workload from the 1,398 ms re-boot and must not be subtracted from it. It measures a first-ever fill on a fresh site, which builds and writes `cache_container`, `cache_discovery`, `cache_bootstrap` and `cache_routes`. The 1,398 ms is a re-boot on a site whose bins are already warm. Both are measured on the same instrument, and neither decomposes the other. `kernel-boot` reads 4.5x the whole cold boot, which is what that difference looks like.

| phase                  | edge cpuTime, min/med/max |
| ---------------------- | ------------------------- |
| interpreter up, no PHP | 402 / **484** / 695       |
| autoload               | 481 / 795 / 930           |
| kernel-new             | 557 / 639 / 940           |
| container-read         | 625 / 788 / 1,049         |
| container-unserialize  | 739 / 1,027 / 1,112       |
| kernel-boot            | 5,839 / **6,246** / 6,632 |
| pre-handle             | 3,371 / 3,923 / 6,277     |
| render                 | 5,489 / 9,525 / 11,093    |

Cumulative, n=3, phase order rotated per sweep. The ladder is not monotonic at that n, so the sub-second marginals are noise. What holds is that `kernel-boot` dominates everything before it. That phase is Drupal building its service container and module handler: not I/O, not the pack, not the interpreter. It would cost the same on any host that could not keep a process alive between requests. PHP-FPM keeps one alive, and that is the whole difference.

The per-object instantiate is 484 ms. A heap-restore or always-warm proposal is scored against that figure.

#### Boot Phases Re-measured 2026-09-23 on `cfw-bootphase`, Free Account

A throwaway deploy of the canonical config, seven sites, with every arm tagged and read back through `obs-cpu.ts` so each cpuTime joins to the request that produced it. Every render arm is controlled on a byte-identical body of **17,686 bytes**, which makes the arms comparable.

| quantity                                  | published              | re-measured 2026-09-23                          | verdict       |
| ----------------------------------------- | ---------------------- | ----------------------------------------------- | ------------- |
| interpreter up, no PHP                    | 402 / **484** / 695    | 415/446/490/523/752, median **490**, n=5        | reproduces    |
| re-boot, warm bins (the 1,398 ms)         | **1,398**              | 1,214/1,259/1,328/1,370/1,432, median **1,328** | reproduces    |
| both bins emptied (`RENDER_COLD_BINS_MS`) | **2,127**, 1,982-2,579 | median **1,229**, n=13, 1,049-2,923             | splits, below |

The first two hold. The 1,398 ms re-boot is the measured re-boot. The warming policy prices its firing against `COLD_BOOT_MS` (2,362 ms), not against this figure; see Warming and the 10-Second Threshold.

The third splits. `RENDER_COLD_BINS_MS` describes three entry points, which its own docblock names as "a first fill, a cold boot or a container rebuild". They do not cost the same. Holding the bins empty and varying only `cache_container`:

| container                 | cpuTime                             |
| ------------------------- | ----------------------------------- |
| warm (1 row)              | **1,229** median, n=13, 1,049-2,923 |
| emptied before the render | **3,080**, n=3, 2,880-3,176         |

The published 2,127 sits between those two medians. The constant describes a mixture of container states. A model that multiplies it charges some sites for a rebuild they will not do, and under-charges the sites that will. `RENDER_COLD_BINS_MS` is still one constant, 2127.0 (`scripts/economics/measured.ts:30`). Splitting it is a change to `scripts/economics/measured.ts` with pinned specs behind it, and that change is not made.

Three rig facts bear on these readings, and each one produced a wrong reading first. One `/migrate?site=X&all=1` returns `done: true` with an empty `router` table. A second call fills it, from 0 to 423 rows. Until then `/` answers 500 with a 61-byte body and `RouteNotFoundException: Route "view.frontpage.feed_1" does not exist` in `watchdog`. Four samples taken against that 500 cost 2,123-4,586 ms, close enough to a real render to pass unnoticed. `migrate()` in `scripts/measure/bootphase/drive.ts` returns on the first `done` (line 87), so it inherits this.

A 500 is not cheap. It boots everything and fails at routing, so its cost is dominated by the same boot a render pays. Status and byte count are the only things that separate the two. `warmInterpreter` is reported by `/drupal` and reads 0 on these arms, which makes them cold-interpreter samples.

#### Warm-Bin Phase Ladder Bounds the Two-Level Bootstrap at 45%

The proposal restores generic Drupal execution state once and attaches tenant state per site. The question is what fraction of a cold path is generic. Measured on a deployed paid worker, `cfw-bootphase`, with cumulative cpuTime per phase, n=3:

| phase                 | cumulative cpuTime |
| --------------------- | -----------------: |
| autoload              |             451 ms |
| kernel-new            |             466 ms |
| container-read        |             510 ms |
| container-unserialize |             477 ms |
| kernel-boot           |             616 ms |
| pre-handle            |             660 ms |
| render                |           1,036 ms |

Re-read 2026-09-24 on the current build (`cfw-boot`, paid, n=5, rotated, tail cpuTime on the object): 500 / 535 / 541 / 531 / 649 / 647 / **1,131 ms**, the same ladder within about 10%. The ~500 ms before Drupal runs anything is the interpreter and the lazy mount. It is the largest single phase of a cold boot.

Generic execution state is 466 of 1,036 ms, so tenant attach is 55% and is the majority. A split recovers at most 45%, of a cost the stale read already removes from the visitor. The two-level split is closed as a mechanism. The objective, a faster cold path, stays open, and the stale-read path covers it.

Read the phases from object invocations only. The near-zero samples in the same tail are the front worker, and a median over both understates every phase.

Boot work is saturated for the regeneration ceiling. Once the fill window amortises the boot, that ceiling is bound by rows written, so a 20x reduction in boot cost per fill moves it about 1%. For the ceiling, rows come first. That is a statement about the ceiling, not about latency. A visitor waiting on a page that must render pays the whole 1,398 ms, and no row budget is involved. Warming removes that cost.

#### Superseded Boot Figures

| Believed                                                                                                                                                      | Measured replacement                                                                                                                                                                                                                                  | Accepted mechanism                                                                                                                                                                | Date       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| The OIDC login costs 3 parks and 3 network trips                                                                                                              | A native curl reading. Through `ParkFetchHandler` the login costs 2 parks, the token POST and the userinfo GET, against the rig Keycloak                                                                                                              | Guzzle's stream transport cannot park, and `ParkFetchHandler` yields from userland                                                                                                | 2026-09-08 |
| `call_user_func_array` leaves no frame, so a park never meets one                                                                                             | A namespaced file compiles the call to `ZEND_INIT_NS_FCALL_BY_NAME`, which leaves a frame                                                                                                                                                             | `park_flatten()` splices the frame out; `array_map` and `usort` still refuse                                                                                                      | not dated  |
| `smtp` is `blocking-outbound`                                                                                                                                 | The send is deferrable by construction, because `MailManager::mail()` returns a bool and nothing waits on it                                                                                                                                          | `deferrable-outbound`                                                                                                                                                             | 2026-09-08 |
| `exit()` leaves an unwind-exit pending, so every following run prints nothing and the host drops the interpreter (n=10 per case, local and deployed agreeing) | `PIB_RUN_EXIT=1` pin: `pib_run` clears the exit                                                                                                                                                                                                       | The pending unwind-exit is cleared at run start                                                                                                                                   | not dated  |
| First-ever boot at 4,269.5 ms fast mode and 9,210.5 ms slow mode, with each first boot rebuilding a 482 KB container                                          | 2,888 ms fast mode (32.4% lower) and 5,867.5 ms slow mode (36.3% lower), n=8 paired, deployed paid workers                                                                                                                                            | The packed row is keyed to the current `DrupalInstalled::VERSIONS_HASH`                                                                                                           | not dated  |
| A flat native harness showed the chain working (`trips=3` and `DONE`)                                                                                         | Run and resume from one scope put the resume frame in the slot the run vacated, so the stale and live parent pointers were the same address. The walk ended by coincidence, and the test fataled on its own reporting line before its last assertion. | The wasm build is the oracle                                                                                                                                                      | not dated  |
| A native PHP showed that a resumed chain never unwinds into its caller                                                                                        | Homebrew 8.5.7 runs the hybrid VM. The wasm build runs `ZEND_VM_KIND_CALL` and unwinds the chain correctly.                                                                                                                                           | Native PHP is not an oracle for this build                                                                                                                                        | not dated  |
| A single-expression contract probe could express the blocking socket capability                                                                               | A probe runs its run and its resumes in one `_run`, and a host that answered inside one `_run` would need no park                                                                                                                                     | `socket.park.inline` measures that case, `tests/integration/park/interpreter.spec.ts` measures the cross-invocation case, and `blockingSocket` is a literal beside `SHIPPED_CRON` | not dated  |

### Warming and the 10-Second Threshold

Cloudflare hibernates an idle Durable Object after 10 seconds, and hibernation discards in-memory state, so `this.php` dies there. Measured on a deployed worker, with an object that mints an id in its constructor and holds a 32 MB allocation, so a changed id means a lost isolate and not a proxy for one:

| re-arm interval     | result                                                         |
| ------------------- | -------------------------------------------------------------- |
| none                | id changed across a 20 s gap, the shortest tested              |
| **8 s**             | **one incarnation across 71 consecutive alarms, 32 MB intact** |
| 12 / 20 / 30 / 45 s | id changed on every probe; `alarmsSeen` never passed 1         |

`KEEP_WARM_MS` defaults to 240,000 (`src/ops/cron.ts:351`), 24x the threshold, so the idle re-arm keeps nothing warm. Arming does not warm. Firing under the threshold does, because the firing resets the idle clock.

#### Past the Threshold, Retention Decides

Past the threshold, retention decides, and placement decides retention. A hibernated object's next instance adopts the interpreter its isolate kept, in 100-692 ms against roughly 2.1-2.3 s of boot, when it lands in that isolate. Measured 2026-09-25 on 12 paid workers over four phases, with every worker at every interval, and a PHP-needing request after 150-300 s idle, n=72 per interval:

| re-arm | adopted | on the 8 workers that ever adopted |
| ------ | ------: | ---------------------------------: |
| 30 s   |     36% |                                54% |
| 60 s   |     15% |                                23% |
| 90 s   |     15% |                                23% |
| 120 s  |     14% |                                21% |

Four workers adopted at no interval. `/serve-stats`, read seconds after each visit, shows `retention.last: null` on every miss, which means no interpreter was in the isolate. The code refused none. A 240 s re-arm adopted about 2%. The default stays 240 s, and 30 s is one of the choices the plan offers (`src/ops/plan.ts:353`, `src/ops/plan.ts:384`).

#### Duration Is Not the Meter; Rows Are

An object waiting on an armed alarm is idle and eligible to hibernate, and an idle-eligible object is not billed for duration. Measured on a deployed worker, n=116 firings across two objects, torn down afterwards:

| meter               |  per firing | per day at 8 s | free budget | share |
| ------------------- | ----------: | -------------: | ----------: | ----: |
| DO requests         |           1 |         10,800 |     100,000 | 10.8% |
| rows, as measured   |           3 |         32,400 |     100,000 | 32.4% |
| rows, after the fix |           1 |         10,896 |     100,000 | 10.9% |
| wall time           |     23.3 ms |          252 s |          -- |    -- |
| duration            | 2.9e-3 GB-s |      31.4 GB-s |      13,000 | 0.24% |

The 10,896 row figure is the one that ships. It is 10,800 firings plus 96 meter-flush rows a day, and it is 10.9% of free's daily rows. The superseded 13,680 figure is listed below.

A firing costs three rows, not one: the `setAlarm`, plus one row each for `flushDailyRows()` and `flushDailyDoRequests()`. Two thirds of a warming tick's row cost was the daily meters recording their own writes. On an idle tick nothing else records, so the counter sustained itself and became most of what it counted. `shouldFlushMeters()` (`src/do/meters.ts:152`) gates both flushes on `meterFlushBudget()`, which scales the flush interval with the remaining row budget. The interval runs from 60 s under load to 900 s at idle. An idle chain flushes once per 900 s, one row a flush, which is 96 rows a day. A flush also never runs more often than the firings allow. An object waking every 240 s cannot flush every 60 s.

The cost is the firing, not the work. Two arms differed by one SQL insert and billed 23.34 ms against 23.14 ms. `tests/integration/fill/warm-alarm-cost.spec.ts` pins the per-tick count at exactly 1.

The meter has no dollar cost on paid plans. $0 marginal on paid, where 328,752 alarms a month sit inside 1,000,000 included object requests. Free's quotas are account-wide. A site that spends its daily meter falls back to the slow re-arm on its own and recovers at midnight UTC.

#### Saturation Term

The model carries a second term for the meter flush, because the flush runs on its own clock and the firings cap it. Folding the flush into a per-arm constant is wrong at every interval except the one it was derived at. `keepWarmFleetCost()` divides the quota by rows per site, not arms per site (`scripts/measure/free-envelope.ts:93`). At the default re-arm and flush, `tests/unit/free-envelope.spec.ts:789` asserts that 219 sites saturate a free account with zero visitors.

#### What Warming Is Worth per Page Class

A cached page answers off `ctx.storage.sql` without booting PHP, so warming cannot make one faster by any amount. The tier that always renders is the authenticated one, because a session-carrying response is never stored in the anonymous bin.

| authenticated page  |     boot |   render |       total |
| ------------------- | -------: | -------: | ----------: |
| neither lever       | 1,264 ms | 2,127 ms |    3,391 ms |
| warm only           |        0 | 2,127 ms |    2,127 ms |
| shell assembly only | 1,264 ms |  ~467 ms |   ~1,731 ms |
| both                |        0 |  ~467 ms | **~467 ms** |

The boot column is a measured subtraction. The render column is derived across instruments and is the softer half. A fragment render measured 4-5 ms of gate-lane wall clock against 20-21 ms for the render it replaces. Applying that ratio to an edge cpuTime figure assumes the ratio transfers.

#### Re-Arm Interval Is Priced per Site

The re-arm interval is priced per site, not held flat. A flat 8 s re-arm charges the same 10,800 firings a day whether the site renders 50 pages or 50,000. Warming pays inside a band that has two ends. Below about 505 renders a day, the firings outnumber the boots they save. Above about 8,640, the site never idles 10 s and is already resident.

`src/ops/thermal.ts` keeps a 64-entry ring of recent arrivals in memory (`ARRIVAL_RING`), so the decision itself costs no rows. `warmDecision()` (`src/ops/thermal.ts:338-360`) warms while `P(render within the hibernation threshold) x COLD_BOOT_MS` exceeds `WARM_FIRING_COST_MS`. The constants are 2,362 ms and 134 ms. At the 505 renders a day break-even, P is 0.05678 (`src/ops/thermal.ts:45`). An explicit `SITE_WARM` wins in both directions (`src/ops/thermal.ts:336`).

`COLD_BOOT_MS` is 2,362 ms. The source records it as cpuTime p50 measured 2026-11-16 on a deployed free worker (n=8, a `/fill` of a cold object). It is not like for like with the 1,264 ms `COLD_BOOT_MS` in `scripts/economics/measured.ts`, which `measure:headlines` did not reproduce. The firing cost comes from the measured crossing of 505 renders a day, not from an assumed figure.

Only renders count toward the rate. A cached page answers off `ctx.storage.sql` without booting PHP, so counting cache hits would warm a site that warming cannot help. The rate divides by the window (`RATE_WINDOW_MS`, 900 s), not by the observed span. Ten renders one second apart are a burst. Dividing by the span would read them as a sustained ten per second.

#### Prewarming Targets a Route Family

The page cache is keyed on the URL. A visitor who arrives on `/node/41` after a save meets a cold object, even though `/node/40` is stored. Prewarming after a save therefore targets a route family, not a URL. `routeFamilies()` (`src/ops/thermal.ts:420`) keys paths by their first segment. Warming one member of the family warms the interpreter every member needs.

#### Superseded Warming Figures

| Believed                                                                 | Measured replacement                                                                                                | Accepted mechanism                                                                                     | Date       |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------- |
| An armed alarm buys no warmth                                            | True at 240 s, false at 8 s, because the firing resets the idle clock                                               | Arming does not warm; firing under the threshold does                                                  | not dated  |
| The firing costs 130 ms, which puts the crossing at 845 renders a day    | The measured crossing is 505 renders a day                                                                          | The firing cost is derived from the crossing: 79 ms, then 134 ms once `COLD_BOOT_MS` moved to 2,362 ms | not dated  |
| The warming policy prices a firing against 1,398 ms                      | The policy reads `COLD_BOOT_MS`, 2,362 ms (`src/ops/thermal.ts:30`); the 1,398 ms re-boot is a separate measurement | `warmDecision()`                                                                                       | 2026-11-16 |
| A warmed object spends 13,680 rows a day at a 60 s flush                 | 10,896 rows a day at the 900 s idle interval, with 96 flush rows                                                    | `meterFlushBudget()`                                                                                   | not dated  |
| `rowsPerAlarmArm` is 1 because a `setAlarm()` is one published row write | Measured at 3 rows per firing before the fix; 1 `setAlarm` row plus amortised flushes after it                      | `FREE_QUOTAS.rowsPerAlarmArm` is 1 (`scripts/generated/quotas.ts:20`)                                  | not dated  |
| `saturatingSites` is 277, dividing the quota by arms per site            | 92 once rows per site were used, and the spec asserts 219 at the default re-arm and flush                           | The flush term binds; rows bind before DO requests                                                     | not dated  |

### Writes

Deployed 2026-09-24 (`cfw-writes`, torn down), the shipping config, n=8 per class, one object per class, each provisioned and warmed before the measured sequence. Rows are exact per call from `scripts/measure/write-workloads.ts`. CPU is the object's per-invocation `cpuTime` from `wrangler tail`.

| op            | charged rows (min/med/max) | statements | replays | cpuTime ms (min/med/max) |
| ------------- | -------------------------- | ---------- | ------- | ------------------------ |
| node-create   | 48 / 48 / 58               | 21         | 4       | 39 / **49** / 1,337      |
| node-revision | 53 / 53 / 64               | 31         | 9       | 50 / **66** / 178        |
| user-create   | 17 / 17 / 30               | 11         | 3       | 450 / **478** / 3,227    |
| file-create   | 7 / 7 / 22                 | 6          | 1       | 14 / **17** / 184        |
| alias-create  | 24 / 24 / 28               | 15         | 2       | 15 / **18.5** / 73       |
| txn-autoinc   | 2 / 2 / 2                  | 3          | 0       | 3 / **4.5** / 19         |
| txn-rowid     | 1 / 1 / 1                  | 2          | 0       | 3 / **4** / 8            |

Replays are narrowed. `dependencyIndexesUpTo()` in `rom`'s `cfw_do_sqlite` `TransactionBuffer.php` sends a replay only the statements that write a table the asked-about statement touches. It falls back to the whole buffer on any failure. A revision's nine passes therefore do not re-send every earlier statement. What remains is index maintenance. `node_field_data` charges 11 rows per stored row, and it and `node` carry 41 of a revision's 56 locally counted rows. `tests/integration/write/amplification.spec.ts` prints the per-table split.

A user create costs 478 ms of CPU, about ten times a node create, while writing a third of the rows. The source attributes that cost to the password hash. An account-creation burst is therefore a CPU problem, where every other write here is a rows problem.

The max column is the first priced call of each class, and on node-create and user-create that call paid a boot. Reporting a mean would fold a 1.3 s boot into a 49 ms write.

A commit charges no rows of its own, so batching statements into one transaction does not lower this meter. Forty statements inside one `transactionSync` charged the same as forty single-statement transactions, and doubling the statement count doubled the charge. The per-statement term is the only one that binds. The meter counts rows rather than time by necessity: `Date.now()` does not advance across synchronous work in a Worker, so a duration taken around a `transactionSync` reads 0 and would be a fabricated measurement.

| Believed                                                                                     | Measured replacement | Accepted mechanism                                          | Date       |
| -------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------- | ---------- |
| Charged rows of 103, 218, 33, 14 and 41 for the same operations, with the same replay counts | The table above      | `dependencyIndexesUpTo()` replays dependent statements only | 2026-08-27 |

#### Signed-In Form Writes Against Native, Local, 2026-12-26

`scripts/measure/write-latency.ts` signs in, posts stock Drupal forms and follows the redirect, and counts what a person waits for: the POST plus the redirected GET. Both arms ran on paisley-park (24 cores, load about 3.4), n=8 per class after one discarded warm-up. The native arm is `docker/vps.yml` (nginx, php-fpm 8.5, opcache and JIT). The drupflare arm is local workerd, `wrangler dev`, on a freshly claimed stock site. No control arm and no deployed run.

| write         | native POST + GET, ms (med) | drupflare POST + GET, ms (med) | ratio |
| ------------- | --------------------------: | -----------------------------: | ----: |
| page create   |          19 + 74 (total 93) |            57 + 92 (total 149) |  1.6x |
| page edit     |          24 + 29 (total 53) |            63 + 81 (total 144) |  2.7x |
| site settings |         17 + 94 (total 111) |           37 + 158 (total 198) |  1.8x |
| user create   |        162 + 67 (total 229) |           743 + 85 (total 831) |  3.6x |

Drupflare does not beat native on writes. A write has to run PHP (validation and hooks), so the only work a cache could skip is the redirected GET, and that page has just changed. The user create POST is mostly the password hash. The warm instance is reused: the run booted one interpreter and recycled none.

The same run with request-time shell seeding switched on for a healthy site measured 232, 230, 206 and 732 ms. The first view after each write was a shell harvest, which renders with the render caches emptied. Later views of one page took 11 to 20 ms against 39 to 145 ms without seeding, and from the third to fifth view both arms answered from a compiled plan in under 1 ms of worker time. Seeding stays limited to a degraded site, as before.

#### Signed-In Admin Browsing on Varbase, Local, 2026-12-26

`scripts/measure/tier-hits.ts` browses nine signed-in paths for three rounds, follows each 503 retry and counts which answers ran PHP. Local workerd on paisley-park, a copy of the same claimed varbase site, one run per arm.

| arm                                 | requests | 503 retries | answered without PHP | total, s |
| ----------------------------------- | -------: | ----------: | -------------------: | -------: |
| before the 2026-12-26 cache changes |       47 |          20 |                    1 |      320 |
| after them                          |       34 |           7 |                    1 |      259 |
| after them, with shell seeding on   |      104 |          95 |                    0 |      662 |
| with `PRIVATE_REPLAY`               |       31 |           4 |                   16 |      134 |

The third row is round 1 only; the run was stopped. A shell harvest renders with the render caches emptied, which on a paged fixture is a cold render per path, so request-time seeding stays off on a healthy site. Only one request was answered without PHP in the first two full runs: a plan needs a live render of the same session every 60 seconds (`PLAN_TTL_MS`), and a round on this fixture takes longer than that.

The `PRIVATE_REPLAY` run by round: 95 s with 1 of 12 requests without PHP, then 31 s with 7 of 10, then 8 s with 8 of 9. Every path ran PHP once, on its first view, and was replayed after that, except `/admin/reports/status`, which is never kept. The tool sends `accept: text/html`, as a browser does; the earlier rows sent `*/*`.

#### Deployed Against Local, 2026-12-26

The same three-hash or one-loop request on local workerd on paisley-park (wall) and on a throwaway paid deploy (`cpuTime` from Workers observability), 8 samples each. One run.

| arm                        | local, ms | deployed, ms | ratio |
| -------------------------- | --------: | -----------: | ----: |
| JavaScript loop            |        59 |          151 |  2.6x |
| `bcryptjs`, cost 10        |       136 |          351 |  2.6x |
| PHP `password_hash` (wasm) |       497 |        1,884 |  3.8x |
| PHP integer loop (wasm)    |        93 |          496 |  5.3x |

The JavaScript arms put the platform's CPU at about 2.6x paisley's. The wasm arms pay a further 1.5 to 2x. Why is not established.

Stock Drupal writes the same day, save plus the page it redirects to, median ms, n=8: page create 93 native, 149 local workerd, 1,002 deployed; page edit 53, 144, 948; site settings 111, 198, 1,230. A memory kill during that run left the object on the paged interpreter for good, and a page save then used 12.8 s of CPU; a kill now keeps a site paged for ten minutes, doubling with each repeat.

A later profile the same day, on a second throwaway (two deploys, n=9 to 10 POSTs per route), put a page-create POST at 365 and 580 ms of `cpuTime`. Its 48 SQL statements and 1,547 bound characters price at about 1 ms, linear memory did not grow across a write, GC was 5% of samples and zlib inflate 3%. The interpreter wasm was 42% of samples flat and cannot be broken down, because the binary has no name section. Against the 57 ms local figure the deployed POST is 6.4x to 10x, so 1.2x to 1.9x stays unexplained over the 5.3x PHP-loop ratio. `exec` was 15% cumulative, which the per-statement arms do not predict; result decoding is untested. Rows written per POST were not captured.

The wasm share of that gap was then reproduced by V8 tier. The two PHP arms were run again on the pinned interpreter in node 26 on paisley-park, once with default tiering and once with `--liftoff-only`, nine samples each, medians:

| arm, ms per request                 | node, tiered | node, Liftoff only | local workerd | deployed |
| ----------------------------------- | -----------: | -----------------: | ------------: | -------: |
| PHP loop, 3,000,000 steps           |           81 |                139 |            93 |      496 |
| 3 x `password_hash`, bcrypt cost 10 |          156 |                557 |           497 |    1,850 |

Against Liftoff, deployed is 3.6x and 3.3x, against 2.6x for the JavaScript arms. The first reading of these figures was that neither the platform nor local workerd left Liftoff, and a longer run seemed to agree. 300 sequential cost-8 hashes in one object on a throwaway paid deploy held at 128 to 137 ms of `cpuTime` per 25-request median after the second request, importing another wasm module at request 151 changed nothing, and `wrangler dev` and `workerd serve` held at 41 to 44 ms against 12 ms tiered and 47 ms Liftoff in node.

That reading was wrong. Later the same day on paisley-park (workerd 2026-10-19, node 26.10), cost-8 hashes held at:

| arm                                      | steady median, ms (range) |
| ---------------------------------------- | ------------------------: |
| node, tuned module                       |      12.85 (12.6 to 13.8) |
| workerd, tuned module                    |           13.0 (12 to 14) |
| workerd, unified module                  |             43 (40 to 46) |
| workerd, unified, `--liftoff-only`, n=40 |           103 (99 to 109) |

workerd tiers up both builds. The unified module's optimized code is 3.3x slower than the tuned module's on this hash, so 42 ms was TurboFan output. The unified module carries the call-shaped paging pass ([the paged interpreter](docs/architecture/paged-interpreter.md)). Deployed 128 to 137 ms against 43 is about 3x, near the platform's 2.6x, and far under the 270 ms that unified Liftoff code would take there. bcrypt is a tight loop over memory, and the cost of the pass on a whole render has not been measured. The extra ratio on the PHP loop arm is still unexplained.

The same events show a warm-up the medians hid. The first three calls of the JavaScript loop after a deploy took 2.3 to 2.7 s of CPU and the rest about 150 ms; the first three bcrypt requests took 2.9 to 3.7 s and the rest about 1.85 s. The first render of a route took 2.2 to 4.4 s and later ones about 0.3 s.

**Running the shutdown work after the redirect does not shorten a save.** A trial deferred the shutdown queue and the named terminate subscribers of a redirecting POST. Local workerd on paisley-park, n=8 per class, median ms, one run per arm at load average 15:

| class            | POST off / on | follow-up GET off / on | total off / on |
| ---------------- | ------------: | ---------------------: | -------------: |
| page create      |      139 / 55 |                12 / 94 |      153 / 150 |
| page edit        |      141 / 84 |               11 / 111 |      152 / 195 |
| site information |      226 / 48 |               15 / 199 |      242 / 250 |
| user create      |     347 / 252 |                11 / 99 |      361 / 350 |

Both lists were empty on every logged save (28 of 28), and a no-op second run cost the same as the real one (median 82 against 89 ms on page create). The 80 to 180 ms is the second run itself or its place in the queue, not callbacks, and was not attributed further. The trial was removed.

#### Password Hashing, 2026-12-26

One cost-12 bcrypt hash on paisley-park: 663 ms inside the interpreter, 181 ms with `bcryptjs` on the host, against 130 ms in native PHP. Host argon2id at 19 MiB and two passes took 48 ms. bcrypt now runs on the host in the same `$2y$` form.

#### Comment Stripping, 2026-12-26

The core and driver packs drop PHP comments unless `STRIP_COMMENTS=0`. Same tree and file index, both ways, on paisley-park:

| quantity                                  | with comments |   stripped |    change |
| ----------------------------------------- | ------------: | ---------: | --------: |
| core pack, raw bytes                      |    48,566,253 | 36,583,342 |    -24.7% |
| core pack, packed bytes                   |    13,131,060 |  9,250,065 |    -29.6% |
| driver PHP source bytes                   |       966,696 |    539,017 |    -44.2% |
| linear memory after `/admin/content`, MiB |         70.31 |      66.06 | -4.25 MiB |

The memory row is one run each way on local workerd; heap in use after the render read 56.70 and 52.77 MiB. Compile time under wasm was not measured.

### Rows Per Fill

A fill writes 2, 8, 19, 14 or 91 rows, depending on what is already warm. `ROWS_PER_FILL` in `scripts/measure/free-envelope.ts` (lines 272-283) names the five classes, and the model defaults to `realRender`. Count from that constant rather than from this line.

| class                    | rows per fill | what it is                                                                                                         |
| ------------------------ | ------------: | ------------------------------------------------------------------------------------------------------------------ |
| `warmReassemble`         |             2 | page bin only, with `dynamic_page_cache` warm; priced on the front page's 2 rows, the dearer path                  |
| `realRender`             |             8 | both bins empty, on `/user/login`; the SQL-bins figure. The shipping default reads 1 (`ROWS_PER_FILL_MEMORY_BINS`) |
| `firstFillAfterMigrate`  |            19 | the front page on a freshly migrated object; not re-measured on the `WITHOUT ROWID` pack                           |
| `firstEverForPath`       |            14 | a path never routed on this object, once the object has filled something else                                      |
| `firstFillOnFreshObject` |            91 | the first fill on a fresh object, which pays the shared-bin warm-up once; not a per-path rate                      |

Every figure is counted at the storage handle, so it includes the host's own writes, notably the `cfw_page` insert that stores the whole rendered page. `tests/integration/rows/per-fill-audit.spec.ts` re-measures each class and pins it. Three consecutive runs read identical counts, so these are exact charges rather than noisy readings.

The most expensive class is the first fill on a fresh object. `cache_discovery`, `cache_default` and `cache_routes` populate once per object, not once per path. The class needs its own row. Charging every new path the fresh-object figure overstates a fleet six-fold, and leaving the class out understates each new site by one such event.

#### WITHOUT ROWID Serve Tables and Cache Bins

The serve tables are `WITHOUT ROWID`, which saves a row per fill. SQLite gives a rowid table's `TEXT PRIMARY KEY` its own unique index, so one logical write is charged twice. Measured on `ctx.storage.sql`: insert 2 to 1, update 1 either way, and the serve HIT still reads one row. 200 rows of 12 KB html cost +0.32% on disk. The cheapest class benefits most. `warmReassemble` went from 3 to 2 rows, with its index charge at zero. The windowed regeneration ceiling moved from 7,575 to 8,196 a day across the serve-table conversion.

Drupal's cache bins follow the same shape. Every bin `DatabaseBackend` creates keys on a TEXT `cid`, and `scripts/measure/index-audit.ts` reports 13 of the 14 with no secondary index at all, so the autoindex was their entire index cost. `scripts/pack/sql.ts` emits the 14 bins `WITHOUT ROWID` (`withoutRowidTables`). `Schema::createTableSql()` in the `cfw_do_sqlite` driver does the same for a bin a module adds at runtime, which the packer never sees (`rom/src/Driver/Database/cfw_do_sqlite/Schema.php`). The conversion was verified through Drupal's own installer. On a steady-state render, charged rows fall from 8 to 6 and the bins' index charge falls from 3 to 0, n=3 with zero spread. `warmReassemble` stays at 2, because it writes only `cfw_page`. The bin conversion bought 1.33x on the regeneration ceiling, and the ceiling moves in the table below do not change that ratio.

Both arms need the same warmth before the comparison means anything. A first pass read 11 to 6, and 3 of those 5 rows came from warmth, not from the conversion. One warming render leaves `cache_menu` and `cache_discovery` cold, so they are written in the control arm and not in the treatment arm. `scripts/measure/index-audit.ts` does not model `WITHOUT ROWID`. It reports "the floor in this schema is 2x" and "factor 1.0 (nothing to win): NO TABLE". Both statements are about the instrument, not the schema. The second would have closed this lever outright.

Two things look like levers and are not. Zero rows of a fill go to `watchdog`, so uninstalling `dblog` buys nothing. Past about 85% off-Worker serving, the binding meter becomes DO requests rather than rows, so trimming rows beyond that point moves a meter the ceiling no longer responds to.

`fillOne()` in `src/do/fill.ts` does not empty `dynamic_page_cache`. Staleness is not the failure mode: tag invalidation reaches a warm entry through its checksum.

#### Scoped Invalidation and the Tag Index

A content change purges only the pages whose tag set the write invalidated. That needs a `tag -> paths` mapping. The mapping is carried as a `tags` column in `cfw_page`, folded into the page INSERT, which costs 0 rows per fill. A separate `(tag, path)` table written at page store was refused, because it took rows per fill from 9 to 39: thirty rows spent per fill to save fills, on the meter the feature exists to move.

`pathsForTags()` (`src/do/invalidate.ts:20`) returns `undefined`, not an empty set, when any stored page carries no recorded tags or its tags do not parse. `undefined` sends the caller to a wholesale purge. A scoped purge that misses a page serves content a visitor can see, which is worse than an extra fill, so an incomplete index purges widely.

| Believed                                                                | Measured replacement                                                                                                                       | Accepted mechanism                                         | Date      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | --------- |
| `firstFillOnFreshObject` is 156 charged rows                            | 103 after the `WITHOUT ROWID` conversion; 91 in `ROWS_PER_FILL` (`scripts/measure/free-envelope.ts:282`)                                   | `WITHOUT ROWID` cache bins                                 | not dated |
| `firstEverForPath` is 24 charged rows                                   | 14 after the conversion, and 14 in `ROWS_PER_FILL` (line 280)                                                                              | `WITHOUT ROWID` cache bins                                 | not dated |
| `realRender` is 12 charged rows                                         | 9 after the conversion; 8 in `ROWS_PER_FILL` (line 276)                                                                                    | `WITHOUT ROWID` cache bins                                 | not dated |
| Windowed regeneration ceiling of 7,575 a day                            | 8,196 after the serve tables went `WITHOUT ROWID`, then 10,869 a day after the cache bins did. The current ceiling is in The Two Ceilings. | `WITHOUT ROWID` conversion                                 | not dated |
| A `(tag, path)` table for scoped invalidation, at 9 to 39 rows per fill | A `tags` column folded into the page INSERT, at 0 rows per fill                                                                            | The page INSERT carries the mapping                        | not dated |
| `fillOne()` empties `dynamic_page_cache`, at 4 charged rows             | Not emptied; 0 charged rows with byte-identical output                                                                                     | Tag invalidation reaches a warm entry through its checksum | not dated |

### Duration Per Operation

`durableObjectsPeriodicGroups` carries `duration`, `activeTime`, `cpuTime`, `rowsRead`, `rowsWritten` and `exceededMemoryErrors`, dimensioned by `objectId` and `name`. `activeTime` is microseconds of wall clock, and `duration` is GB-s. `DO_GB_ALLOCATED = 0.128` (`scripts/measure/gbs-per-operation.ts:19`). Ingestion lags ~8 minutes.

| class                    |  GB-s/op | wall clock | rows/op | active/cpu |
| ------------------------ | -------: | ---------: | ------: | ---------: |
| first migration          | 0.322641 | 2,520.6 ms | 3,952.0 |        14x |
| render, 3 bins emptied   | 0.309374 | 2,417.0 ms |    82.8 |     **1x** |
| render, page bin emptied | 0.158422 | 1,237.7 ms |    31.2 |     **1x** |
| stored page              | 0.002868 |    22.4 ms |     1.0 |        20x |
| node save                | 0.340949 | 2,663.7 ms |   306.0 |     **1x** |
| cron run                 | 0.002017 |    15.8 ms |     0.0 |        16x |
| invalidate + refill      | 0.190584 | 1,488.9 ms |    89.8 |     **1x** |

`cpuTime` is a lower bound on billed duration, and the gap is a property of the workload. `activeTime / cpuTime` is ~1x on a render, a node save and an invalidate-plus-refill, and 14-20x on a migration, a stored-page serve and a cron run. Use the class's own ratio, or measure it.

There is no wake cost on the serving path.

### Where Render CPU Goes

Per render on the shipping interpreter, wasm costs 22.58 ms against 4.003 ms native, a 5.64x whole-render gap. The 22.58 ms figure is an A/B on uninstrumented `renderMs` with the cache-context memo on (2026-08-30). The native total comes from the bucket run below, and its denominator is an open item.

| bucket                               | native ms/render | wasm ms/render | wasm/native | calls/render, native / wasm |
| ------------------------------------ | ---------------: | -------------: | ----------: | --------------------------- |
| renderer                             |            0.983 |          5.750 |       5.85x | 34 / 34                     |
| events                               |            0.939 |          4.867 |       5.18x | 7 / 7                       |
| `cache_contexts`                     |            0.498 |          2.750 |       5.52x | 113 / 127                   |
| `render_cache.get`                   |            0.344 |          2.342 |       6.81x | 6 / 6                       |
| **assets.resolve**                   |            0.102 |          2.042 |  **20.02x** | 3 / 3                       |
| theme                                |            0.407 |          1.517 |       3.73x | 14 / 14                     |
| `twig.execute`                       |            0.251 |          0.733 |       2.92x | 14 / 14                     |
| attachments                          |            0.085 |          0.925 |      10.88x | 1 / 1                       |
| access                               |            0.036 |          0.183 |       5.09x | 2 / 2                       |
| residual                             |            0.358 |          2.292 |       6.40x |                             |
| **total (probe run, memo disabled)** |        **4.003** |     **23.400** |   **5.85x** |                             |

Every row is from one probe run on 2026-08-30. Native `php-cli` 8.5.7 ran at n=30 and wasm 8.5.2 through `cfw_do_sqlite` and the compiled container at n=60, both at load 3.1-4.3. The probe disabled the shipped cache-context memo, so the `cache_contexts` row is the un-memoized cost and is not what ships.

**The renderer is 5.85x and the largest bucket on both sides.** Call counts match in every bucket except `cache_contexts` (113 native, 127 wasm). The other buckets sit between 2.92x and 10.88x. `assets.resolve` at 20.02x is the only structural outlier.

| was believed                                                                                                             | replaced by                                                       | mechanism accepted                                                                                                                                                                                                                                                                                                                                  | date       |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Per-bucket multipliers: renderer 1.6x, events 4.3x, cache_contexts 5.8x. The renderer figure was out by a factor of 3.7. | The bucket table above                                            | The published figures came from `pw_bench_breakdown()`, reachable only through `src/probes/min.ts` and pinned to the 8.3 `vendor/static-free-v1` interpreter and the `drupal-min` and `drupal-std` packs. `assets/.assetsignore` does not publish those packs. The shipping binary reports `pdo_sqlite: false`, so the 8.3 route cannot be revived. | 2026-08-30 |
| Whole-render wasm 23.400 ms, 5.85x                                                                                       | 22.58 ms, 5.64x, with the memo on                                 | `pw_install_probes()` swapped in a subclass of core's `CacheContextsManager`. That removed `Drupal\drupflare\Cache\MemoizedCacheContextsManager`, so the probe measured the object without the memo. The memo is worth 1.85 ms/render, 7.7% in wasm, against 9.7% native.                                                                           | 2026-08-30 |
| Whole-render gap 8.5x                                                                                                    | 4.4x matched pair (below)                                         | A curl wall clock against an in-process native render double-counted local HTTP, the front worker and the edge-cache layer.                                                                                                                                                                                                                         | 2026-08-30 |
| A DO-local cache in front of the Drupal bins is bounded at 4.4%                                                          | 0.81 ms (3.5%), collectable only by a PHP-side cross-request memo | The wasm cost is the bridge crossing, not the SQLite read. Removing 30 host SQL statements per render, 60% of host SQL, moved the render by nothing across bracketed arm orders.                                                                                                                                                                    | undated    |

**The wasm side is a scratch Durable Object.** It subclasses `SitePhpDurableObject` and wraps the real `fillOne()` path. Three constraints apply. Boot, probe load, decorator install and all N renders run inside one `fetch()`, because the interpreter is recycled between invocations. `Request::create()` does not reach the DO router and answers 302 to the installer, so renders go through `fillOne()`. Decorators installed after a render report every service as `preexisting` and attribute 1 ms of 1,484, where a correct install attributes 1,291 of 1,433. workerd's clock is 1 ms granular (`minStepMs` 0.999928), so each figure is a tick count over 60 renders.

**Matched pair, 2026-08-30: 4.4x.** 23 ms wasm `renderMs` from `/__assemble?bins=page,dynamic_page_cache` against 5.20 ms native from `scripts/bench/render-breakdown.php` purging the same two bins, on one machine. The 5.64x above uses a different native total (4.003 ms). The two are not reconciled in this text.

Two increments compare wasm with wasm and native with native, so they do not depend on the cross-binary multiplier:

- Emptying the `render` bin costs native +11.0 ms and wasm +22 ms, so pure extra rendering is 2.0x. The renderer is the best-behaved part of the system.
- A `dynamic_page_cache` HIT that renders nothing still costs 13 ms and 6 host statements. That fixed floor, not the rendering, is where the multiplier lives. Attributing it is open.

**The one measured lever: CSS/JS aggregation, -3.2 ms/render, 14.3%.** `system.performance` ships `css.preprocess` and `js.preprocess` at `false`, Drupal's installer default. The page carries 60 `<link>` and 11 `<script>` tags against 9 and 2 with aggregation, and 17,779 bytes against 12,304. Bracketed in both arm orders with no probe decorators, n=40 per arm: median 21 to 18, minimum 19 to 16, p25 20.3 to 17.7. The ON arm wins in both orders. Aggregation also removes about 5,400 bytes from every stored `cfw_page` row.

**Aggregation cannot ship as configured.** The saving is real, and the page it produces has no CSS and no JavaScript. The route works. `AssetControllerBase::deliver()` keeps the whole query string through its redirect, the `include` parameter decodes to six real libraries, and the aggregate answers `200 text/css`. It answers 69 bytes, the licence header alone, because the source files are missing. 0 of 12 sampled CSS files are readable in MEMFS, and the per-file pack cannot supply them either.

| ext        | entries in `assets/drupal-pf/core.pf.json` |
| ---------- | -----------------------------------------: |
| `.php`     |                                      8,162 |
| `.yml`     |                                      1,401 |
| `.twig`    |                                        945 |
| **`.css`** |                                     **13** |
| **`.js`**  |                                      **0** |

The packs skip `.css` and `.js` because PHP never opens them and the asset layer answers `/core/**` for the browser. Aggregation is the one feature that makes PHP open all of them, so `optimizeGroup()` concatenates nothing. The -3.2 ms is the measured cost of not resolving 60 files into the head. Collecting it means putting about 600 CSS and 200 JS files into the pack or the lazy-mount index, which costs asset bytes and MEMFS residency inside a 128 MiB isolate. That is an engineering task to price against 3.2 ms.

**The bin-cache lever is worth about 0.81 ms, not 4.4%.** Eleven cache reads at 0.074 ms each come to 0.81 ms, 3.5% of the render. The cost is the bridge crossing, not the read. Native SQLite time is 0.249 ms of 5.676 ms at 0.0062 ms a query. A host-side cache cannot collect it, because PHP still calls `cache->get()` and still crosses the bridge to ask. Only a PHP-side cross-request memo collects it: within-render repeats are 0.0% and across-render repeats are 87.5% over 11 distinct keys. That memo carries the cache-tag invalidation risk, and this project has shipped one leak of that class.

**A cross-path shell is 80.5% of the bytes and 3-16% of the CPU. The direction is closed.** Anonymous pages are nearly identical. Censused over six pairs, overlap is 85.0-97.8%, median 86.6%, with 14,305 bytes common to all four paths in runs of 120 bytes or more. Per-element self-time over 30 renders per path puts the shell blocks plus `t:block` at 1.432 ms of 51, 2.8%. Counting the entire `html_tag` head as shell gives 8.199 ms, 16.1%. That is an over-estimate, because per-element probe overhead lands on the numerator. The arithmetic needs 57.3%.

The two numbers diverge because the shell blocks are already in `cache_render`. They are 80% of the bytes because they are large chunks of markup, and about 3% of the CPU because rendering them is a cache read and a string concatenation. The cost is the 45.633 ms of non-element pipeline work (events, `cache_contexts`, twig, theme, `render_cache`, `assets.resolve`), which runs once per request whatever the page contains. No shell artifact removes it.

An independent instrument agrees. A `dynamic_page_cache` hit reuses the whole cached page render array, every shell block included, and still costs 13-14 ms of a 23 ms render. If the shell were the CPU, reusing all of it would collapse the cost. It does not.

**Batching `RenderCache::getMultiple()` is worth about 0.33 ms, because Drupal already batches.** Counted without a clock, `/node` runs 5.5 single `get()` calls and 1.1 `getMultiple()` calls covering 7.7 items per render, through `CachedStrategy`. Collapsing the remaining singles removes 4.5 crossings at 0.074 ms each, a third of the noise floor below.

**The noise floor comes from two identical arms.** A `cache.render` decorator that intercepts nothing gives two identical arms at n=100 each. `RenderCache::get()` resolves its bin through `variation_cache_factory`, so the swap cannot fire, and its counters read `{served: 0, missed: 0, batches: 0}`. Deltas between the identical arms:

| statistic | delta between identical arms |
| --------- | ---------------------------: |
| min       |                         0.00 |
| p25       |                         0.00 |
| median    |                        -1.00 |
| mean      |                        -0.45 |

Median and mean drift by up to 1 ms on nothing at all. Min and p25 do not. Minimums are the basis for reporting, and no lever under about 1 ms is measurable on a loaded machine.

**Repeat rates by layer.** The repeat shape is a property of the layer, and the layers differ:

| layer                                         | within-render repeat | across-render repeat | distinct keys |
| --------------------------------------------- | -------------------: | -------------------: | ------------: |
| host crossings, cache-bin reads               |   **0.0%** (0 of 88) |                87.5% |            11 |
| host crossings, on a `dynamic_page_cache` hit |   **0.0%** (0 of 48) |                87.5% |             6 |
| PHP service, `convertTokensToKeys`            |                99.4% |                ~100% |            15 |
| PHP service, `getLibraryByName`               |                89.4% |                ~100% |            11 |
| PHP service, `getLibrariesToLoad`             |                95.3% |                ~100% |             6 |

A request-scoped memo on a PHP service hits 89-99% and saves nothing, because the repeated call is already an array lookup. That was measured three times, with identical minimums each time. A request-scoped memo on a host crossing is worthless by construction, because there is no second call to serve. Only a cross-request memo on a host crossing has headroom, and it is 0.81 ms. Drupal already caches inside the request, and the bridge is crossed once per distinct key. No third category remains to search.

**Two hypotheses are refuted with native controls. Do not re-propose either without new evidence.**

| hypothesis                                   | measurement      | mechanism accepted                                                                                                                             | date    |
| -------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Freezing the Symfony listener dispatch table | 0.0057 ms/render | 7 dispatches resolve 36 listeners. Symfony already caches the sorted array per event name, so a precomputed table replaces one array read.     | undated |
| Rebuilding per request                       | 0.0403 ms/render | The cost spreads across `drupal_static_reset()`, the 13-service `RequestResetter` loop, `Html::resetSeenIds()` and the response `json_encode`. | undated |

**`events` is not a subsystem that can be optimised.** Inclusive listener invocation measures 6.004 ms on a 5.514 ms render, so essentially the whole render happens inside listeners. The 26.6% share below is exclusive attribution, the glue between buckets, not a component. The events multiplier (5.18x in the bucket table) is the interpreter multiplier on object-graph and hashtable work, which wasm does worst. Twig's string concatenation is what wasm does best. The two numbers agree.

**The multiplier is not a share.** It is how much slower wasm is than native for a bucket. Reading it as a share misranks the work. The share of a native steady-state render, per bucket, from `scripts/bench/render-breakdown.php` over 5 accumulated renders at 5.676 ms each:

| bucket             | ms/render | calls/render | share |
| ------------------ | --------: | -----------: | ----: |
| events             |     1.512 |            7 | 26.6% |
| renderer           |     1.388 |           34 | 24.5% |
| `cache_contexts`   |     0.598 |          113 | 10.5% |
| theme              |     0.547 |           14 |  9.6% |
| `render_cache.get` |     0.427 |            6 |  7.5% |
| `twig.execute`     |     0.322 |           14 |  5.7% |
| residual           |     0.605 |              | 10.7% |

`events` is 7 calls costing 1.512 ms, so the listeners do the work rather than dispatch overhead. A frozen listener table would return only the resolution part of it.

#### The Cache-Context Memo

`convertTokensToKeys()` is called 51 times over 13 distinct token lists on a steady-state front page. So 74.5% of the calls repeat a list already answered in the same request, and no token list produced two different answers. That second fact is what makes a memo sound. Core recomputes every time: `optimizeTokens()` plus a `getContext()` per surviving token, with nothing remembering the previous result. The nested `optimizeTokens()` calls fall from 51 to 13 with the memo. `scripts/bench/context-memo.php` is the instrument, and `MemoizedCacheContextsManager` in the `drupflare` module is the change.

Measured on three interleaved pairs at n=25, native and local: 4.006 ms to 3.619 ms median, about 9.7%. Every pair favours the memo, and the rendered body is identical at 12,330 bytes in both arms.

**The generation carries the account, and that is the safety argument.** `AccountSwitcher` changes the current user mid-request, and `user.permissions`, `user.roles` and `user` all read from it. A request-keyed memo would serve a key computed for the previous account. That is the uid-1 leak shape this project has shipped once. The generation carries the account id. `load-classes.php` in the `drupflare` sibling asserts that an account switch invalidates the memo. Removing the account id from the generation makes that assertion fail with `[probe]=first`, the stale key.

#### The Recompute Census, And Why A1 Did Not Generalise

The A1 memo (the cache-context memo above) removed 74.5% repeated work from one service and took about 9.7% off a render. `scripts/bench/recompute-census.php` searches for the same shape elsewhere. It ranks methods by repeat rate times cost, not by cost alone, because cost alone ranks the renderer first, and the renderer does work that is not repeated. Wrappers are generated from each service's runtime class. `language_manager` is `ConfigurableLanguageManager` with the language module and `LanguageManager` without it.

Repeats are common and already cheap. Of the services the census reached, `language_manager::getLanguage` repeats 91.7% over 12 calls, `entity_type.manager::getDefinition` 96.0% over 25, and `current_user::id` 96.2% over 26. The whole recoverable total is 0.0556 ms of 3.904 ms, 1.4%. Those services carry their own static caches, so a repeat costs a property read. What made `convertTokensToKeys()` worth memoising was the real work in each call: `optimizeTokens()` plus a `getContext()` per token, 113 times.

**The census reports swapped services separately.** Nine of fifteen services were swapped into the container and never called, because their consumers captured them at construction: `placeholder_strategy`, `html_response.attachments_processor`, `asset.resolver`, `render_cache`, `router.route_provider`, `module_handler` and three more. A zero from one of them reads like a service with no repeated work, and all four added to chase the placeholder cost were in that set. The census reports `swappedButNeverCalled` separately, so a zero is not read as a measurement. A container swap has produced a silent zero twice, once for the router and once here.

#### Two Levers Priced And Not Taken

**A DO-local cache in front of the Drupal bins is not a lever.** Native SQLite time is 0.249 ms of 5.676 ms per render, which caps any read-side change at 4.4%, before any invalidation risk. That cap prices the read. The wasm cost is the bridge crossing (see "Where Render CPU Goes"). The cache also does not touch rows written, which is the meter that binds. The write-side saving was already taken by the `WITHOUT ROWID` cache bins (`src/do/provision.ts`).

**Route-match memoisation is refused on a mechanism, not on its size.** Route matching is 1 call per render at 0.138-0.159 ms with zero repeats within a request, so a request-scoped memo saves nothing by construction. A cross-request memo is bounded at 3.8%. `AccessAwareRouter::matchRequest()` runs the access checks, so memoising its result would carry an access decision from one request to the next. Only the matching below access could be memoised safely, and that is less than 3.8%.

#### Anonymous Specialisation Is Already Built, Three Times

Per-listener timing on a 4.5 ms steady-state render. The shared `events` bucket cannot show this breakdown.

| listener                                                             |    ms | share |
| -------------------------------------------------------------------- | ----: | ----: |
| `kernel.view` :: `MainContentViewSubscriber`                         | 2.762 |   61% |
| `kernel.response` :: `HtmlResponseSubscriber`                        | 0.775 |   17% |
| `kernel.response` :: `HtmlResponsePlaceholderStrategySubscriber`     | 0.304 |  6.8% |
| `kernel.request` :: `RouterListener`                                 | 0.181 |  4.0% |
| `kernel.response` :: `DynamicPageCacheSubscriber`                    | 0.069 |  1.5% |
| `kernel.request` :: `AuthenticationSubscriber` (x2)                  | 0.015 |  0.3% |
| `MaintenanceModeSubscriber`, `TimeZoneResolver`, `ReplicaKillSwitch` | 0.020 |  0.4% |

**The whole pool that an anonymous specialisation of session, auth and user negotiation would remove is about 0.035 ms, 0.8% of a render.** It is that small because the host renders anonymous fills with no cookies, so Drupal's session and authentication paths short-circuit on their own. `kernel.request` in total is 4.3%, and most of that is the router.

Nothing is left to win, because the fast path exists three times over. `page_cache` is enabled and returns from `kernel.request` before the listeners above run, `cfw_page` sits above it, and the edge cache sits above that. The render measured here is the triple-miss path. A fourth anonymous branch would add a security-relevant check, the kind of check that has failed in this project before, to recover 0.8%.

**The one anonymous-specific target with its own measurement is the placeholder strategy, at 0.304 ms (6.8%).** `big_pipe` is enabled. BigPipe placeholders only a session-carrying render, so on an anonymous fill its per-placeholder negotiation runs and declines every time. Forcing the single-flush strategy when the host reports an anonymous fill is a semantic no-op there. Not built. The number is recorded so it can be scored.

**A router measurement needs a rebound reference.** Swapping the `router` container entry after boot throws `ServiceCircularReferenceException` (`router -> router.no_access_checks -> router.request_context -> router_listener`), the same cycle `pw-probe.php` documents for Twig. Swapping it after the first render succeeds but reads 0 calls, because `router_listener` holds the original object from its construction. A zero from a probe that was never reached reads like a router that costs nothing. The listener's reference is rebound by reflection, as `pw_probe_twig_in_engine()` does for the theme engine.

### Install and Module Enable

One router rebuild is **2,095 rows**. A module enable through Drupal's own `ModuleInstaller` costs about 20,533 rows, of which `router` is 84%. That is about 4 enables per day on free. Chunking is already in place and cannot help, because the rebuild is a repeat, not a burst.

**The Twig bake is saturated.** Six paths bake byte-identically to three, because Drupal's templates are shared.

### Storage

| item                                      |                                                              bytes |
| ----------------------------------------- | -----------------------------------------------------------------: |
| heap snapshot, cold object                |                                          36,175,872 over 552 pages |
| heap snapshot, configured and served once |                                           9,699,328 over 148 pages |
| seed database                             | 4,616,192, of which 1,320 of 1,321 rows are identical across sites |
| filesystem in SQLite                      |                                                              **0** |

**The producer always writes the cold shape.** `snapshotStep()` fires on an alarm that arrives with no resident interpreter, boots `BOOT_KERNEL` and images. It does not need the site to have been configured or served, so a fresh site captures the cold shape. The gate also requires `HEAP_IMAGE=1` (default `0`), no deployment env, and a pack generation (`src/do/boot/heap-image.ts`). A deployed probe on 2026-09-09 read 37,158,912 restored bytes. That is the 36,175,872-byte cold row, not the 9,699,328-byte one. `linearMemoryBytes` read 113,770,496 before the cold pass.

**Restoring the cold shape costs more than booting.** The 2026-09-09 arms measured 1,912 ms against 1,264 ms unimaged (n=5 and n=4, ranges not overlapping) on the 36 MB cold shape, so the restore costs about 648 ms more. That is why `HEAP_IMAGE` is off by default. The extra time was the JavaScript inflate (810 ms of `cpuTime` for fflate against 199.5 ms native at 37 MB, n=10 per path, 2026-12-17), and the codec inflates natively now. A deployed run on 2026-12-18 read the cold image at 2,810 ms against 4,523 ms plain (n=6 each, object `fetch` plus `alarm`, 1,713 ms below plain against a plain spread of 1,708 ms) with 14.6 percent more rows per cold round, and the shared boot image at 1,201 ms with no extra rows. The cold heap image stays off until its `/node` bodies are diffed against plain's, which that run did not keep. See [the runtime configuration](docs/configuration/runtime.md).

| was believed                                                           | replaced by                                                          | mechanism accepted                                                                                                        | date                       |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Image saves 314.5 ms, measured on a 9.7 MB configured-and-served shape | Restore costs about 648 ms more than booting on the 36 MB cold shape | Both readings are correct about the image each run took. The producer takes the cold shape on a fresh site's first alarm. | undated, before 2026-09-09 |

**The cost is the row count and the inflate.** Four paid workers ran at the same instants, fully cold, with an 11,206,656-byte elided image, n=12 per arm:

| image shape               | visitor wall p50, ms | object cpuTime p50, ms |
| ------------------------- | -------------------: | ---------------------: |
| no image                  |                2,303 |                  1,704 |
| 200 KB deflated rows (57) |                2,918 |                  1,981 |
| 2 MB deflated rows (6)    |                2,550 |                  1,823 |
| 2 MB raw rows (6)         |                2,345 |                  1,639 |

Measured 2026-09-25. Raw rows remove the penalty and still only match booting, because this image replaces the kernel boot and nothing after it. A warm image taken right after a render (53.1 MB, 27 raw rows, restored 12 of 12) read 2,366 ms wall and 1,603 ms cpuTime, against 1,412 ms and 1,015 ms booting at the same instants. No image shape beats a boot.

Cross-site heap dedup is **34.7-38.0%** on a provisioned pair, n=7. `tests/integration/heap/snapshot-dedup.spec.ts` holds it as a band. A pair of bare objects (no database) reads 39.94%, 39.94% and 76.03%. That arm is reported and not quoted, because the fraction swings on the little structure those objects share.

| was believed                                       | replaced by                                                                                                                                                                                          | mechanism accepted                                                                                                                                                                                                                                                | date       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Dedup 33.09%                                       | Band 34.7-38.0%, n=7                                                                                                                                                                                 | The figure was 33.09% until 2026-08-28. Nothing guarded it, which is how it drifted.                                                                                                                                                                              | 2026-08-28 |
| Dedup pinned at 37.79% with a 0.00005 tolerance    | Band 34.7-38.0%                                                                                                                                                                                      | Three identical runs indicate a mode, not zero variance. Seven runs read 0.3472, 0.3779 five times and 0.3797. The outliers appeared under full-suite load, which is why the spec passed alone and failed in the gate. A tolerance that tight fails on the truth. | undated    |
| XOR-delta at page granularity beats plain encoding | Refuted. The one-node arm read 1.65x worse than plain gzip on three consecutive runs, and reads 0.974 and 0.976 after the `WITHOUT ROWID` cache bins and one added container class changed the heap. | Parity is not a lever. 2.5% does not pay for a delta format, a base-image dependency and a restore path, against site-image dedup at 34.7-38.0%.                                                                                                                  | undated    |

Raw over best encoding on the live heap is **5.6-5.8x**. The spec asserts a band around parity, not a direction. The best diverged arm lands on 1.000. Interned strings are 2.1-3.0% of linear memory against a 10% threshold.

Content-keying the page store saves 21.05% of bytes on a real nine-path corpus. Drupal's 404 is byte-identical across paths, and that one class is the entire saving. It costs 4 charged rows against 2 for a new body, because a `TEXT PRIMARY KEY` costs a table row plus an index row. Storage binds nothing here (30,880 bytes against a 5 GB allowance). Rows bind regeneration.

### Image Derivatives

The toolkit runs `@gmitch215/tinyimg` in the front worker, not in the object, so it never meets PHP's heap. The module has zero imports and one memory, so wrangler's `CompiledWasm` rule is the whole integration. The wasm header declares a 64 MiB maximum, which is a ceiling and not a reservation. 56 transforms of a 768x512 JPEG settled linear memory at 4,194,304 bytes and left it there.

Measured on a deployed FREE worker. `cpuTime` is amortised over 10 transforms per invocation, median of 12 invocations, with a source-only arm as the control at 0 ms. Input is `victoria-sponge-umami.jpg`, 65,418 bytes, 768x512, all four shipped styles as WebP:

| style     |   px | laptop wall clock | edge cpuTime |
| --------- | ---: | ----------------: | -----------: |
| thumbnail |  100 |              3 ms |      36.3 ms |
| medium    |  220 |              7 ms |      48.6 ms |
| large     |  480 |             22 ms |      63.5 ms |
| wide      | 1090 |             32 ms |     188.2 ms |

**Laptop wall clock understates the edge by 6 to 12x, non-uniformly**, so the local table cannot be scaled into a threshold. `INLINE_TRANSFORM_MAX_EDGE` is 480 from this reading (`src/ops/image/transform.ts`). `large` at 63.5 ms is produced during the request, and `wide` at 188.2 ms goes to the fill queue.

**Build the source image once, outside the timed region.** Building the source PNG in JS dominates every cell and reads about 130 ms flat across three styles that differ by 6x in real work. Caching it, with a source-only control (`?only=source`), separated the transform from its setup.

An image style is write-once-serve-many. Drupal generates a derivative on first request and serves the stored file afterwards, so the CPU is paid once per derivative, and later requests read the stored file. That is what makes a per-transform figure this size affordable.

**gd as a third engine loses to tinyimg.** libgd 2.3.3 with libjpeg 9f, libpng 1.6.44 and zlib 1.3.1, built with emcc 6.0.9 to a standalone native module (252,329 bytes, seven stubbable imports), was deployed beside tinyimg on a paid throwaway. n=20 each, same 3000x1571 JPEG to 1090 px, `cpuTime`:

| engine          | median | range   |
| --------------- | -----: | ------- |
| tinyimg to JPEG | 184 ms | 118-322 |
| tinyimg to WebP | 214 ms | 163-428 |
| gd to JPEG      | 294 ms | 199-495 |

gd cannot write WebP without libwebp, which the pipeline defaults to. Through burrow's dylink it did not load. An interpreted side module needs its host to supply emscripten's `invoke_*` setjmp calls, the allocator with `memcpy`/`memset`, and dlmalloc's `GOT.mem` globals.

The shipping build answers the 40 gd functions that the WordPress, Joomla and Drupal image paths call by routing them to tinyimg on the host (`src/ops/capability-contract.ts`). Pixel functions (`imagecolorat`, drawing and text) stay undefined. What gd inside the interpreter would add is those pixel functions and the direct gd calls from contrib code. Only gd inside the interpreter provides those.

## Free Plan and VPS Comparison

### Free Plan Ceilings

The free plan has two aggregate daily budgets, and neither is the 10 ms per-invocation CPU cap. Serving is bound by Worker requests, at 3.0M visits/month. Regeneration is bound by rows written, at 50,916 renders/day at the shipping default and 10,866 with `MEMORY_CACHE_BINS=none`. `bun scripts/measure/free-envelope.ts` prints both ceilings and fails a workload that misses either.

#### Ceilings and the Model

The cap constrains one execution unit, and the architecture decides what an execution unit is. 20 Durable Object hops accumulate 142 ms with no single invocation over 10 ms.

The cap does not fail a Durable Object invocation. It fails a Worker handler only under sustained heavy CPU. A single invocation reading 1,882 ms of `cpuTime` completed on a deployed free worker on 2026-09-07. A probe of back-to-back burns of about 1.5 s completed the object 10/10 at 1.35-1.54 s. The Worker handler completed two burns, then was killed at 412 ms, and every call after that was killed at 10 ms. The front worker's image transform does not reach that limit at page-load rates. On a fresh free deploy, 1090 px transforms of a 3000x1571 JPEG ran 30 in sequence and 40 in two concurrent waves of 20, at `cpuTime` p50 ~180 ms and max 493 ms, with every invocation reported as `success`. Where between those two workloads the Worker limit sits is unmeasured.

| ceiling          | what it limits                     | bound by                  | free                      |
| ---------------- | ---------------------------------- | ------------------------- | ------------------------- |
| **Serving**      | visits/month answerable at all     | Worker requests, 100k/day | **3.0M/month**, saturated |
| **Regeneration** | distinct pages re-rendered per day | rows written              | **50,916/day**            |

Two properties decide most arguments about the free plan.

A cache hit is not free. It costs one Worker request whether or not PHP runs, so a 99%-cached architecture rescues CPU and buys no extra visits.

Decomposition is not free. The DO quota counts alarm invocations, so slicing spends the meter it is trying to dodge. A measured 6-way split took fills from 5,555 to 4,166/day.

Score any proposal with `bun scripts/measure/free-envelope.ts`. The script fails a workload that misses either ceiling, and `tests/unit/free-envelope.spec.ts` covers the arithmetic.

#### Cache-Bin Census

The shipping default holds `dynamic_page_cache` and `menu` in memory (`DEFAULT_MEMORY_CACHE_BINS`, `src/do/levers.ts:230`). `MEMORY_CACHE_BINS=none` is the off switch and the conservative arm.

| arm                                                   | rows/fill | regeneration/day | bound by |
| ----------------------------------------------------- | --------- | ---------------- | -------- |
| `MEMORY_CACHE_BINS=none`, `realRender` class          | 8.20      | **10,866**       | rows     |
| `dynamic_page_cache` in memory, warmth mix            | 2.50      | 35,641           | rows     |
| **shipping default**: `dynamic_page_cache` and `menu` | 1.75      | **50,916**       | rows     |

The alarm chain and the fill window give the same ceiling. Duration would take over only below ~0.27 rows/fill.

A census chose `menu` for the default. Each reconstructible bin was held in memory on a fresh object, in the audit's sequence, so its figures map onto the model's classes.

| held in memory       | rows/fill | regeneration/day | bound by |
| -------------------- | --------- | ---------------- | -------- |
| `dynamic_page_cache` | 2.50      | 35,641           | rows     |
| + `menu`             | 1.75      | **50,916**       | rows     |
| + `render`           | 2.25      | 39,601           | rows     |
| + `discovery`        | 2.40      | 37,126           | rows     |
| + all three          | 1.40      | 63,645           | rows     |

`menu` is the only candidate that writes on a warm re-render, and the class carrying 70% of the mix is that warm re-render, so it is the largest single step. Adding `render` and `discovery` takes a fill to 1.40 rows and the ceiling to 63,645. Both are refused, on costs the rows census cannot see. Both refuse a stale entry. `discovery` sits at its 64-entry bound, evicting, and adds 12.4 MiB of heap. `render` fits the heap but makes the first render after an interpreter drop 2,696 ms against 1,450 (medians, n=10, deployed, forced recycle), for about 1.5% of a free day's rows. The shipped two cost a cold reassemble 1,324 ms against 1,073 all-SQL. They stay, because they take a modelled free day's rows written from 72% of the quota to 32%.

Every arm produces a page identical in content, not just length, once two values are normalised. Neither value relates to a cache bin. The first is the random `form_build_id`, which `Html::getId()` shortens by a byte whenever the token contains consecutive hyphens. The second is `permissionsHash`, an HMAC keyed on each site's randomly minted private key.

`menu` also refuses an entry whose tag checksum moves through SQL alone. That matters more for `menu` than for any other bin, since a menu save invalidates every cached page.

#### Duration

Duration does not bind. This is measured on a deployed object. A steady-state fill costs 209-308 ms of wall clock with three bins emptied (n=9). A fill reassembling from a warm dynamic page cache costs 52-95 ms (n=18). The first fill after an idle boots and costs 4.5-8.4 s. `x-worker-ms` agrees with billed `activeTime` to within 2-6%. Priced at the 308 ms maximum, duration allows 329,748 fills a day.

#### Per-Class Pricing

Each class is priced on its dearer path, and the two classes differ on which path that is. `/user/login` realRenders in 8 on SQL bins and in 1 at the shipping default, with `dynamic_page_cache` and `menu` in memory, and reassembles in 1. `/` realRenders in 3 and reassembles in 2, because the login form carries six `dynamic_page_cache` variants to the front page's one. So `realRender` comes from login and `warmReassemble` from `/`. The audit spec drives `/user/login` for `realRender`, so the `/` figure of 3 is not pinned by a test. Pricing the reassemble at the login figure made the warmest priced class undercut a real fill, and `fill-bins.spec.ts` fails on exactly that.

#### Warming Subtraction

The regeneration ceiling subtracts warming. `warmForced()` warms an unset paid site. An unset value on free is the thermal policy's call (`src/ops/cron.ts:421`). At the 8 s interval a warmed object spends 10,896 rows/day and 10,800 DO requests/day keeping itself resident. A warmed object is the paid default.

`src/ops/thermal.ts` declines to warm a site below about 505 renders/day (`BREAK_EVEN_RENDERS_PER_DAY`). A site at the regeneration ceiling renders far above that crossing by construction, which is why the subtraction applies to the ceiling specifically. `envelope({ warmed: false })` is the control arm without the subtraction. Its current answer is not stated here; see the superseded defects below.

`meterFlushBudget()` scales both daily meter flush triggers with the remaining budget. At the ceiling it answers 25 rows and 60 s, where a lost count could change a decision. A warmed site checkpoints 96 times a day.

#### Superseded Modelling Defects

| Defect                                                                 | Effect                                                                                                                   | How found                                                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Regeneration ceiling did not subtract warming (until 2026-09-22)       | Windowed figure 10,869 to 9,685/day, 10.9% lower; alarm chain 2,777 to 2,477                                             | The warming a paid object spends on keeping itself resident: 10,896 rows/day and 10,800 DO requests/day at the 8 s interval |
| Unset paid sites were not warmed (until 2026-09-25)                    | Ceiling assumed no warming spend                                                                                         | Not stated                                                                                                                  |
| Cold fill priced at 180 sliced invocations (2026-09-23)                | Alarm chain 2,477, DO-bound, 4x below the fill window                                                                    | Control: no slicing code exists; a deployed free worker drains a batch in one invocation, verified to k=20                  |
| Audit harness charged its own `DELETE`                                 | `realRender` and `warmReassemble` read one row high                                                                      | Control: both cold classes unchanged, since a `DELETE` matching no row writes nothing                                       |
| `byR2ClassA` unconditional (2026-09-23)                                | Regeneration capped at 33,333/day with no R2 binding                                                                     | Invisible until rows/fill fell below 2.65                                                                                   |
| Class quoted instead of the mix                                        | Optimistic at the shipping default, where `realRender` sits above the mix; conservative at SQL bins, where it sits below | The mix is valid in both configurations                                                                                     |
| Duration priced at the cold-bins figure of 2,127 ms (until 2026-09-24) | Made duration read as binding at 47,749/day                                                                              | Measured on a deployed object: 209-308 ms steady-state fills, with `x-worker-ms` agreeing with `activeTime` to 2-6%         |
| Daily meters checkpointed on a flat 60 s clock                         | Row half read 12,240; a warmed site checkpointed 1,440 times a day                                                       | `meterFlushBudget()` scales both triggers with the remaining budget. Not stated how it was found                            |
| `envelope({ warmed: false })` answer (2026-09-23)                      | 10,869 before the fixes above; the current answer is not stated                                                          | Not stated                                                                                                                  |
| Shipping default was `dynamic_page_cache` alone (2026-09-23)           | `menu` added: 35,641 to 50,916/day, 2.50 to 1.75 rows/fill                                                               | Census of each reconstructible bin held in memory on a fresh object                                                         |

#### R2 Public Bucket

A page served from an R2 public bucket on a custom domain is answered through the CDN without invoking the Worker. That is the only lever worth more than 2x on serving. Its floor is **3.3x**: R2's 10M Class B operations/month against 100,000 Worker requests/day.

The off-Worker share has an optimum. Modelled on the default mix, 77% peaks at 432,900 views/day, and 99% falls back to 336,700. Past the crossover, the share spends a 333,333/day meter to save a 100,000/day one.

#### Cloudflare Images Meter

Cloudflare Images allows 5,000 unique transformations per month on free. It fails as a hard cap. Every image style is a transformation, so 10 styles over 2,000 images is 4x over.

The meter is projected, not counted. The object multiplies its styles by its images on each alarm and records `budget.image_transforms` at 80% (`src/ops/supervisor.ts:422`). A projection suits this meter because the count is a function of content and configuration, both known in advance, and the meter is monthly, so it does not clear at midnight.

The meter is opt-in. The default image engine is `tinyimg` (`IMAGE_ENGINE`, `src/env.ts:189`). It encodes in the front worker over `@gmitch215/tinyimg` and has no transform allowance. It spends CPU, which neither ceiling binds. `IMAGE_ENGINE=images` selects Cloudflare Images. It is the only one of the two that encodes AVIF, and the meter above is what that choice costs.

#### Durable Object Duration Meter

Durable Object duration on free is 13,000 GB-s/day. It bills the 128 MB an object is allocated regardless of use, on wall clock rather than CPU. At the measured traffic it does not bind. The exposure is hibernation eligibility; see `### Hibernation` in this report.

### Comparison Against a VPS

On the anonymous cached path, drupflare serves at 2 ms p50 against the VPS's 3 ms, and at 4 ms p95 against 49 ms, on the same rig. The tag-invalidated re-render is 30 ms against 24 ms, 1.21x, on server clocks with n=25.

#### Replica Topology Figures

The replica curve is 1.00 / 1.72 / 3.64 / 7.10 / 15.19x at 1 / 2 / 4 / 8 / 16 lanes, 95% at sixteen. The curve was taken with `?lane=N` addressing each object directly, so it states the topology: N objects, driven separately and summed.

Routed throughput is a different and smaller number. Driven through the front worker, with the affinity hash choosing the lane and the primary also serving bucket 0 and feeding replication, it is 4.74x at 16 lanes (16 clients) and 4.54x at 64 clients. The latency effect is larger than the throughput effect: p50 falls 16.4x and 24.8x. Four defects had to be fixed before any routed reading meant anything; see the `Replica Scaling` section.

Driven alone on a deployed paid worker, one object serves 31 authenticated renders/s at p50 216 ms, and 268 cached pages/s at p50 ~20 ms.

A site is not one object. A namespace holds unlimited objects, an authenticated GET writes no authoritative state under this SAPI, and a site has replica lanes. Writes spread too: a lane runs the write, discards its own effect and forwards the statements to the primary, which stays the sequencer. What still serialises there is the commit itself and any write whose target originates a value a lane may not mint.

The architecture wins by avoiding renders. An uncached render costs 2,127 ms of edge `cpuTime`, and one Durable Object is one thread that cannot be made bigger.

#### VPS Arm

`docker/vps.yml` runs nginx and PHP 8.5 FPM with opcache and tracing JIT against the same Drupal tree and the same site database this project serves, so the runtime is the only variable. The opcache settings are in `docker/vps/Dockerfile`. At 32 concurrent clients the anonymous cached path holds 438 req/s, and the VPS falls to 122 req/s.

Under concurrency, drupflare wins every cell but one tie and holds ~312 req/s flat from c=4 to c=32, while the VPS declines from 204 to 144 on the front page and from 67 to 62 on admin. The generator's own ceiling on the same machine is 8,308 req/s against nginx and 1,231 req/s against the front worker, so neither arm is generator-bound. These figures are local, on one workerd, and do not include the replica pool's 3.29x.

#### Authenticated Convergence

One session driven sequentially converges at request 4 and holds. Two changes make that true. `rotatesSession()` (`src/ops/edge/plan.ts:696`) compares the response's cookies against the request's jar, and the `csrf` slot is substituted rather than generated. The private key belongs to a site that will never have a second witness.

| path                     | VPS converged p50 | drupflare converged p50 |
| ------------------------ | ----------------: | ----------------------: |
| `/` authenticated        |             11 ms |                **5 ms** |
| `/admin/content`         |             71 ms |                **5 ms** |
| `/user/1`                |             56 ms |                **5 ms** |
| `/admin/structure/types` |             18 ms |                **6 ms** |

#### Tag-Invalidated and Cache-Hit Pages

| shape                                                                               | drupflare |   VPS |      ratio | instrument    | n          |
| ----------------------------------------------------------------------------------- | --------: | ----: | ---------: | ------------- | ---------- |
| Tag-invalidated page                                                                |     30 ms | 24 ms |      1.21x | server clocks | n=25       |
| Dynamic page cache hit, the shape a save leaves on every page it did not invalidate |     22 ms | 24 ms | Not stated | Not stated    | Not stated |

The 30 ms includes 1 ms of no-work Durable Object hop. A save calls `purgeForTags()`. `bumpGeneration()` leaves `dynamic_page_cache` alone on the `cachetags` reason, so only tag-matched entries die. The tag-invalidated ratio therefore covers only the pages a save touches. Every other re-queued page renders from a dynamic-page-cache hit at 22 ms, against the VPS's 24 ms, which drupflare wins.

#### Superseded Comparison Figures

| Superseded claim                                                                                              | Replacing measurement                                                                                                                                                                                                                                    | Mechanism now accepted                                                                                                                                                                                                                                                                     | Date       |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| 32 ms against 25 ms, 1.28x                                                                                    | 30 ms against 24 ms, 1.21x; n=25 with the arm order rotated per cell; `X-Drupal-Dynamic-Cache: MISS` verified on both sides; server clocks. Two further runs the same day read 1.36x and 1.21x on a machine with 9.9 GB of swap, which is the resolution | The published figure was gate-queue time and a render of a different page; the next three rows give the causes                                                                                                                                                                             | 2026-09-19 |
| The drupflare arm rendered, timing a bare `/fill` after `/bump`                                               | Six of seven samples answered `{"filled":null,"remaining":0}`                                                                                                                                                                                            | `/bump` re-queues paths and arms the fill alarm; `fetch()` holds the gate, so the timed call waited behind that batch and found an empty queue                                                                                                                                             | 2026-09-19 |
| The VPS arm rendered a different page                                                                         | 23,284 bytes and ten node teasers, against drupflare's 17,692 bytes and none; after `vps:down -v` the two agree to 0.2%                                                                                                                                  | The `vps-db` volume is not re-seeded by `vps:up`, so it held content from an earlier run                                                                                                                                                                                                   | 2026-09-19 |
| Neither arm was guarded                                                                                       | The corrected run verifies `X-Drupal-Dynamic-Cache: MISS` on both sides and rotates arm order per cell                                                                                                                                                   | The render cells ran `vps` then `edge` in fixed order while the curve cells rotate                                                                                                                                                                                                         | 2026-09-19 |
| The rig purged the whole bin, so the worst case was measured as the common case                               | Scoped purge through the save path, where only tag-matched entries die                                                                                                                                                                                   | `bumpGeneration()` leaves `dynamic_page_cache` alone on the `cachetags` reason                                                                                                                                                                                                             | Not stated |
| 225x, from dividing 2,127 ms by 9.47 ms (an external review)                                                  | Not a comparison: the numerator is the edge render with both bins emptied, and the denominator is a native warm-kernel render                                                                                                                            | The division compares two workloads, two instruments and two machines; each value is correct                                                                                                                                                                                               | Not stated |
| 9 ms against 31 on a logged-in front page, from the authenticated arm                                         | `rotatesSession()` answers whether a response changes a cookie the request carried, and a re-sent session cookie does not refuse                                                                                                                         | `planEligibility()` refused any render whose response carried `Set-Cookie` (`skip:set-cookie`). PHP re-sends the session cookie on every `session_start()` while `session.cookie_lifetime` is non-zero (Drupal ships 2000000), so the compiled-plan tier never compiled a plan on any site | Not stated |
| The tier needed two distinct sessions of one role set to agree, so a single-editor site never produced a plan | One session converges at request 4 with the `csrf` slot substituted and a private key for a site with no second witness                                                                                                                                  | Two sessions of one role set differ in one value on an authenticated page, the session CSRF token in the logout link, which `PlanSlot` had no kind for. Two renders of `/`, 103,697 bytes each, differ in that one token in two places, and every `data-contextual-token` is identical     | Not stated |

#### Wasm Penalty

The 3.57x penalty is a warm-kernel ratio between two interpreters on one machine, with the container already built. The edge figure is the whole request, so the ratio does not apply to it. The `page_cache` row is 1 ms because a stored-page serve runs at a 20x `activeTime/cpuTime` ratio. A render runs at 1x, so no divisor carries across.

| Superseded claim                                       | Replacing measurement                                           | Mechanism now accepted                                                                                                                                                                        | Date             |
| ------------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 34 ms for the wasm-penalty row, which is `9.47 x 3.57` | The deployed meter reading, which is 62x above the 34 ms figure | An arithmetic product of a native measurement and a local ratio, published under a provenance code meaning measured on deployed infrastructure, and 62x below what the deployed meter reports | Until 2026-08-29 |

`scripts/bench/render-breakdown.php` labels the 33.8 ms basis as an inference in its own header.

## Replica Pools

### Replica Scaling

A Durable Object is single-threaded, and a site is not limited to one object. A namespace holds unlimited objects, so the throughput question is how far a site's request population can spread across them. Replicas raise how many pages run at once. They leave each page's service time unchanged.

#### Authenticated Reads Write No Authoritative State

An authenticated GET writes no authoritative state under this SAPI, which is what makes spreading it possible. Steady-state rows written per render, from the per-table write tally on a real render:

| path                     | rows written | authoritative                                                 |
| ------------------------ | -----------: | ------------------------------------------------------------- |
| `/`                      |            9 | none                                                          |
| `/user/1`                |           34 | none                                                          |
| `/admin/content`         |           47 | none                                                          |
| `/admin/people`          |           71 | none                                                          |
| `/admin/structure/types` |           45 | none                                                          |
| `/admin/reports/status`  |           39 | `key_value`, `key_value_expire`, `watchdog`, `cfw_http_queue` |

No `sessions` row, no `users_field_data.access`, no `flood` row and no form state is written. Core attaches `UserRequestSubscriber` to `KernelEvents::TERMINATE` and throttles the access write by `session_write_interval`. This SAPI never dispatches terminate, so the write does not happen. Core behaviour is not read from this repository. `tests/integration/replica/invariant.spec.ts` is the only guard on this property.

#### Replica Safety Depends on the Request

Replica safety is a property of the request, not of the route. The status report showed it. On a warm fetch cache the report wrote only `key_value`. On a cold object it also wrote `watchdog`, because the advisories fetch failed and Drupal logged the failure. `watchdog` appears on any authenticated GET where Drupal logs, so a route allow-list would be wrong in one direction or the other.

A table name is not an effect either. `key_value` holds two kinds of row:

- `update_fetch_task:*` and `update:update_project_projects`, a disposable fetch queue. A replica may drop these.
- `state:system.private_key`, which Drupal mints lazily and uses to key CSRF tokens and other HMACs. Two replicas that each mint their own issue tokens the other rejects. The private key must arrive by replication or at seeding, and a replica never generates it.

The guard in `src/ops/replica/policy.ts` is effect-based. It walks the capabilities installed on the PHP module, classifies each SQL statement against the tables a replica may own, and refuses any statement it does not recognise. A hand-kept list would miss capabilities. `cfwOidcClaims`, which deletes a durable ticket, and `cfwTcp`, which queues an outbound exchange, had both drifted out of `CROSSING_NAMES` (`src/ops/crossings.ts`).

#### The Scaling Curve on a Fixed Burn

The arm runs a fixed CPU burn, not Drupal. The absolute rates are not Drupal's; the shape is the measurement. Concurrency scaled with the replica count, so per-replica offered load stayed at 48 connections. Zero errors in every cell.

| replicas | throughput |    p50 |      p95 |      p99 |   scaling | ideal |
| -------: | ---------: | -----: | -------: | -------: | --------: | ----: |
|        1 |     91.4/s | 528 ms |   634 ms |   639 ms |     1.00x |    1x |
|        2 |    187.7/s | 499 ms |   592 ms |   710 ms | **2.05x** |    2x |
|        4 |    288.9/s | 526 ms | 1,900 ms | 2,180 ms |     3.16x |    4x |
|        8 |    523.2/s | 543 ms | 1,824 ms | 2,288 ms |     5.72x |    8x |

p50 is flat across every arm, so per-request service time does not degrade as the pool grows. The primary fed every pull without measurable degradation. Replication lag was 13-87 ms.

#### The Scaling Curve on Replicated Drupal

The same shape holds with real replication. This arm runs authenticated Drupal renders across a replicated pool. The generator's own ceiling was measured first at 121.9 req/s.

| lanes | median req/s | vs 1 lane | usable runs |
| ----: | -----------: | --------: | ----------: |
|     1 |         5.99 |     1.00x |      3 of 3 |
|     2 |        12.17 |     2.03x |      1 of 3 |
|     4 |        19.69 |     3.29x |      2 of 3 |
|     7 |            - |         - |  **0 of 3** |

At 2.03x and 3.29x the replicated arm matches the burn arm's 2.05x and 3.16x, so replication adds no cost the topology arm did not already show. The rates sit two orders of magnitude below the burn arm because these are real renders. Only the ratio is comparable across the two arms.

The "usable runs" column is the finding. At 7 lanes every lane withdrew and no run completed. The 2-lane and 4-lane arms lost runs to the same cause, so each arm was scored only on the runs that survived. The ratios above are a floor. Re-measure the curve with readmission in place (see Withdrawn Lanes Readmit on a Quiet Site).

#### The Shortfall at 4 and 8 Was the Instrument

The 4-lane and 8-lane shortfall in the scaling curve read as a missing scaling property. A re-measure on a deployed free worker shows the pool scales to 16. The rig addressed each object directly with `?lane=N`, used a fixed iteration count, not a wall-clock loop, interleaved the arms, and ran an N=1 control on both sides of the sweep. Measured 2026-09-10.

| lanes |        vs 1 lane |
| ----: | ---------------: |
|     1 |            1.00x |
|     2 |            1.72x |
|     4 |            3.64x |
|     8 |     7.10x, 7.20x |
|    16 | **15.19x (95%)** |

The generator ceiling was 2,068-2,120 req/s against a maximum observed 77.6 req/s, so it constrains nothing. The control endpoint that does no work reached 958 req/s, which rules out the generator as the cap at N<=4.

| replaced mechanism                 | measurement that replaced it                      | mechanism accepted                                         | date       |
| ---------------------------------- | ------------------------------------------------- | ---------------------------------------------------------- | ---------- |
| Pool stops scaling at 4 to 8 lanes | 15.19x at 16 lanes, control repeated at both ends | Ascending sweep with a control taken once; the decay below | 2026-09-10 |

**One object decays under load, and the decay is not attributed.** A single object steps to about 2x slower after roughly 180 requests or 5 CPU-seconds. Traced at c=1 on a fresh object, `x-worker-ms` p50 per 30 requests reads 43, 55, 53, 49, 55, 54, 111, 106. A linear pool plus that decay reproduces the 5.72x at 8 replicas, so the arms above need no scaling limit to explain them. Little's Law closes at 1 and 2 lanes and opens a gap at 4 and 8, because those arms ran on objects that had already decayed.

`durableObjectsInvocationsAdaptiveGroups` returns no rows on free, so throttling and extra work stay unseparated. An object driven for 20 minutes read 1,431 ms on a path that starts near 116 ms. Pool scaling is not the open question; this decay is.

The method lesson: an ascending sweep with the control taken once at the start cannot tell a scaling limit from a time-dependent decay in the object. Repeat the control at both ends, or interleave the arms.

Three instrument errors each produced a confident wrong curve:

| instrument                                 | error                                                           | result                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `while (Date.now() < until)` as a CPU burn | The clock does not advance between I/O, so the loop never ends. | Every request errored after about 37 s.                                                             |
| Shared-counter round-robin across replicas | Distribution was uneven.                                        | A flat curve, 102 / 99.6 / 110. Pinning one replica per worker gave 1.00 / 1.80 / 2.14.             |
| Fixed concurrency across arms              | Each arm got a different per-replica load.                      | N=1 collapsed with 2,227 errors at 160 connections. N=8 ran 20 per replica and was never saturated. |

#### The Same Curve on Paid Drupal

This arm renders `/admin/content` on N independently provisioned sites with a session, 6 connections per site, so per-site offered load is constant. It runs in both arm orders on the same four objects, because ascending order is a warming ramp. Paid account, undated in the source.

| sites | A per site | B per site | mean |        p50 A/B | order in A / B  |
| ----: | ---------: | ---------: | ---: | -------------: | --------------- |
|     1 |     5.16/s |     5.95/s | 5.56 | 1,172 / 993 ms | first / last    |
|     2 |     6.57/s |     6.92/s | 6.75 |   840 / 819 ms | middle / middle |
|     4 |     6.70/s |     6.87/s | 6.79 |   958 / 929 ms | last / first    |

The run made 2,498 authenticated renders with zero non-200 responses and zero error-tail entries across both runs. Per site the rate is flat from 2 to 4 sites (6.75 against 6.79). That linear range is the criterion the replica decision rests on.

**N=1 is about 18% lower in both orders, so the warming ramp does not explain it. The cause is not attributed.** The leading candidate is per-object background work. `alarms` ran 65-73 per arm regardless of N, so one object absorbs all of its own fill and GC, while a pool of four spreads the same work across four lanes. If so, a pool buys tail insulation as well as throughput. That claim is untested.

Little's Law closes at each point. 194 ms service x 6 connections = 1,164 against a measured p50 of 1,172 at N=1. 152 x 6 = 913 against 840 at N=2. The p95 and p99 sit close to p50 (1,411 and 1,414 at N=1), so the settle works. The multi-second tails came from the objects' own fill batches, not from service time.

#### Spreading Work Across Objects

One job spread over Durable Objects gets parallel CPU. One job spread over a service binding does not. Measured 2026-11-22 on the paid account. One coordinator invocation starts k calls of a fixed wasm CPU kernel at once (about 0.83 s of CPU each, digests checked against a local run). The client times the batch, 5 reps per cell. Each call returns a module-scope id, so co-tenancy is read, not inferred.

| where the k calls run              | k=2   | k=4   | k=8   | k=16   | isolates              |
| ---------------------------------- | ----- | ----- | ----- | ------ | --------------------- |
| Durable Objects of one class       | 1.90x | 3.77x | 5.76x | 10.97x | k distinct, every rep |
| Durable Objects of k classes       | 1.96x | 3.79x | 7.66x |        | k distinct            |
| Durable Objects in k scripts       | 2.08x | 4.03x | 7.63x |        | k distinct            |
| a Worker through a service binding | 1.04x | 1.05x | 1.06x | 1.06x  | one, in 24 of 25      |

Speedup is k times one call's wall time divided by the batch wall time. Distinct object ids get distinct isolates whatever the class, and the batch wall stays near one call's. Service-bound calls land on the caller's isolate and run one after another. The one cell that split across two isolates finished in half the time. A fan-out of render or fill work goes to objects, not to a service binding.

#### How a Replica Starts

The log carries changes and cannot carry a beginning. `planApply()` requires every record to build on the one before it, so an object at generation 0 with an empty database cannot reach a primary at generation 900, however many records it receives. A bulk copy fills that gap. It copies rows, not statements, and whole tables, not one write.

`GET /__replica?action=snapshot` produces the copy, starting with the table plan and then one page of one table. `POST /__replica?action=restore` consumes it. The two steps are split the way `action=log` and `action=apply` are split, so the object that produces state and the object that consumes it are never the same. A restore is refused on a primary. It clears the tables it copies, so aiming one at the object that owns the state would be the most destructive thing the route can do.

A copy that spans several invocations is torn by design. The primary keeps serving while its rows are read, so table A can sit at generation 12 while table B sits at 13. No generation number describes that state. Each chunk states the generation it was read at. A chunk that disagrees with the generation that began the copy is refused. The position stays marked in-flight until the whole copy lands. A chunked log apply uses the same marker, so `positionTrust()` refuses both, and one function answers whether a replica's number is real.

A fresh install does not hold `system.private_key`, so no replica of a new site could be admitted. Drupal mints the key on first use, not at install. On a just-provisioned site, `key_value` holds `state:system.cron_key`, `state:install_time` and `state:install_task`, and not the private key. The key is in `MANDATORY_STATE` because two objects minting their own would issue CSRF tokens the other rejects. `admissionVerdict()` therefore refuses every replica of a new site until the key exists.

The mint is in `src/site/php/first-run-config.php`, composed by `firstRunConfig()` in `src/drupal/php/site.ts`. It calls Drupal's own `private_key` service, so the value matches a lazily minted one. `tests/integration/owner/firstrun.spec.ts` derives its asserted names from `MANDATORY_STATE`. Removing the mint turns two cases red and leaves the unclaimed-site control green.

| documented claim                                                         | what the code and rig showed                                                                                                                                                                      | mechanism accepted                                         | date    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------- |
| The primary mints the key with `\Drupal::service('private_key')->get()`. | No call to that service existed under `src/`. A rig showed three lanes at `CREATED` through 40 provision steps each, then `VERIFIED` in 1 step each once one `/user/login` render minted the key. | `firstRunConfig()` mints the key through Drupal's service. | 2026-09 |

A documented fix is a claim like any other. `bun run check:reachability` catches a module nothing imports, and `MUST_BE_CALLED` catches an export nothing calls. Neither catches a sentence in a document, so grep for the call before a document cites a fix.

The direction of the unknown flips between request time and restore. At request time an unclassified table routes to the primary, because serving from unchecked state is a correctness failure a user sees. In a restore an unclassified table is copied, because a table missing from a replica costs whatever it held with nothing naming the restore as the cause. Every copied unknown appears in the plan.

#### Object Role Comes From the Object Name

`REPLICA_READ_ONLY` is deployment-wide. Set on a site with more than one object, it makes the primary read-only too. The role is per object, and the id the router already uses to address the object carries it. `SITE.get(idFromName('example.com#r1'))` names a replica, and no client request changes which id is used.

The alternative was a header that the front worker sets and the object pins on first sight. That design needs a forgery check, a contradiction check, a strip-first rule on every subrequest, and handling for a first request arriving before a restore. The name-derived design needs none of these, and `ctx.id.name` is already read in the same file.

Lane 0 is the primary, not a lane apart. Excluding the primary would idle the object that holds every warm cache while replicas boot cold. With `REPLICA_COUNT=0`, the modulus is 1 and every request lands on the primary, so no special case is needed.

A lane's readiness is not routing state. A lane that is not `SERVING` answers 421 with `x-cfw-retry-safe` computed from `didMutate()`, and the router retries on the primary. The cost is one extra hop while a lane is not ready, and the front worker keeps no cache that could go stale.

The readiness check runs before any interpreter exists, which is the one place the `replicaHandoff()` default is wrong. With no guard to ask, `didMutate()` reads as "not provably clean", and the refusal downgrades to a 500 that the caller must not retry. The call site states the exception, and the default stays as it is.

The var and the name mean different things. An object put into replica mode by the var has no stage lifecycle. Nothing drives it, so it sits at `CREATED` indefinitely. Applying the readiness check to it would refuse every request it receives and make the generation fence unreachable. `isPoolLane()` in `src/do/replica/role.ts` is the narrower question, and the readiness check asks it.

#### Lane Lifecycle and Staleness Bound

`action=provision` on the primary creates and fills a lane. Each invocation copies a bounded number of rows and returns the cursor to the caller, which holds it. Provisioning runs on the primary because it is the object a caller can reach. A lane that reaches `VERIFIED` arms its alarm. Each firing pulls `action=log` and applies it. `admissionVerdict()` in `src/ops/replica/admission.ts` decides promotion to `SERVING`. A lane below `SERVING` runs its alarm chain at 2 s (`CATCH_UP_INTERVAL_MS`, `src/do/limits.ts`).

The staleness bound is set by `DEFAULT_REPLICA_LAG_MS` (30,000 ms, `src/ops/replica/routing.ts`), and `REPLICA_LAG_MS` overrides it. Without the tightening, catch-up runs on the idle re-arm, so a lane can serve a copy four minutes behind the primary and still look healthy.

Measured on the next armed firing after promotion:

| configuration                    | next firing |
| -------------------------------- | ----------: |
| with `REPLICA_LAG_MS` tightening |   30,000 ms |
| without it                       |  240,000 ms |

The test could not see the difference until its harness matched production. The workers lane runs with `SITE_WARM=1` and production does not. Warming re-arms at 8,000 ms, already inside the bound, so the case passed whatever the guard did. The spec sets the shipped default, and the case fails correctly without the guard.

An earlier guard was armed only when no alarm existed, on the belief that an idle serving lane fires once and stops. `alarmBody()` ends in an unconditional re-arm, so the guard could not fire.

#### Withdrawn Lanes Readmit on a Quiet Site

A withdrawn lane needs a whole re-copy, not a resume. What a withdrawn lane holds is untrusted: it withdrew on a position it could not trust or a record it could not apply. The lane clears its torn-copy markers, returns to `CREATED`, and calls `action=readmit`. The primary queues the lane number. The provisioning driver repairs the lane before it grows the pool, and dequeues it only after a copy finishes.

The repair runs on a quiet site. The load that made the lane withdraw moves to the primary the moment the lane rejoins, so waiting for contention to clear would extend the outage.

| replaced behaviour                                                                                                                                                                                                                                                   | measurement                                                                                  | mechanism accepted                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A `WITHDRAWN` lane stayed withdrawn. The stage machine permitted `WITHDRAWN -> CREATED` but nothing performed it, the alarm stopped re-arming, and the primary chose lanes above its `lanes_provisioned` high-water mark, so a copied number was never chosen again. | 7-lane deployment: every lane withdrew and no run of the read-scaling arm produced a number. | Readmission through `action=readmit`, with the repair queue above. |

#### The Routed Pool

The figures above address each object directly, so they measure topology, not the product. A routed measurement drives the front worker and lets affinity choose the object. Four independent defects made every routed reading before 2026-09-19 meaningless. Each had to be fixed before the next became visible.

|   # | defect                                                                   | cause                                                                                                                                                                                                                                                                                                        | fix and control                                                                                                                                     |
| --: | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | A lane pinned its own origin.                                            | Drupal derives the session cookie name from the request host. `canonicalOrigin()` pins trust-on-first-use per object, so each lane pinned the load generator's service-binding host. Every visitor resolved as uid 0 while the session row existed.                                                          | A lane with the pin repaired answered 200 `administrator,authenticated`. An unrepaired lane answered 421, given the same cookie in the same second. |
|   2 | `malformed()` refused a sparse log.                                      | It required `generation === parent + 1`. `sealGeneration()` seals one record per invocation, so gaps are normal. The shipped log held 360 records across generations 30 to 901.                                                                                                                              | The first skipped generation no longer refuses a record. A refusal would withdraw the lane into a full re-copy.                                     |
|   3 | A snapshot was not sealed.                                               | A fresh lane started off a record boundary and withdrew on its first record.                                                                                                                                                                                                                                 | The snapshot is sealed to a record boundary.                                                                                                        |
|   4 | `bufferForReplication()` opened a record with `parent: commitSeq() - 1`. | The code assumes the invocation seals at the current sequence. It seals at whatever the sequence reached by the end. A buffer opened at 69 could seal as `{parent: 68, generation: 70}` while record 69 already chained from 68, so two records claimed one parent. A lane met the second as `out of order`. | Root cause. Defects 1 to 3 were each necessary and none was sufficient alone.                                                                       |

The instruments are part of the design. `x-cfw-replica` (`REPLICA_HEADER`, `src/ops/replica/routing.ts`) names the object that answered the request. It did not always do so, and a pool serving nothing read as one carrying the traffic. `x-cfw-failover` and `x-cfw-failover-reason` (`src/site/decorate.ts`) sit beside it. `lastWithdrawal` (`src/do/stats.ts`) records why a lane left, because readmission overwrites `lastCatchUp` before it can be read.

With all four defects closed, authenticated admin pages measured over a fixed 20 s window per cell. Served count is the metric, not a rate, because a rate over elapsed time charges an arm twice for its own tail.

| lanes | served c=16 | vs 0      | p50 c=16 | served c=64 | vs 0      | p50 c=64 |
| ----: | ----------: | --------- | -------: | ----------: | --------- | -------: |
|     0 |          62 | 1.00x     |  5969 ms |          98 | 1.00x     | 16048 ms |
|     1 |          54 | 0.87x     |  7712 ms |          78 | 0.80x     | 33741 ms |
|     2 |          79 | 1.27x     |  3172 ms |         154 | 1.57x     | 10431 ms |
|     4 |          81 | 1.31x     |  2867 ms |         147 | 1.50x     |  6506 ms |
|     8 |         128 | 2.06x     |  1715 ms |         220 | 2.24x     |  6125 ms |
|    16 |         294 | **4.74x** |   364 ms |         445 | **4.54x** |   647 ms |

Twelve cells had zero failovers, and all 31 lanes across the five sites were `SERVING` at the end. p50 falls 16.4x at 16 clients and 24.8x at 64.

The value of one lane depends on saturation. Below saturation a lane loses: 0.87x at 32 clients and 0.98x at 64. Affinity hashes over two buckets, so one lane takes about 60% of the traffic onto an object with colder Drupal bins and adds no parallelism. Above saturation a lane wins decisively: 2.06x at 128 clients. An `atLeastTwo()` floor in `laneTarget()` was tried on the first two rows and removed once the 512-client arm was in. Autoscaling fires on sustained queueing, which is the saturated regime.

The saturated curve, 512 concurrent clients over 200 distinct authenticated node pages per site, same 20 s window, on a generator with the shard-rotation fix:

| lanes | served c=512 | vs 1 lane | 500s |
| ----: | -----------: | --------- | ---: |
|     0 |        **0** | n/a       |    0 |
|     1 |          426 | 1.00x     |    1 |
|     2 |          814 | 1.91x     |   26 |
|     8 |    **1,889** | **4.43x** |    0 |

The 8-lane cell is the cleanest in the set. It served 1,889 requests, 90.2% of them through lanes across all eight objects, with zero failovers and zero 500s at the highest load driven. The 4-lane cell is withheld. Its site returned 199 500s in 1,518 requests, while neither the smaller nor the larger pool returned any. Two hypotheses (per-object load, then lane count) were each refuted by the next cell. The rig was torn down before a re-drive. A site-specific fault is the remaining explanation, and it is unproven. The 32-lane cell is also withheld, because it read zero lane-served requests against a healthy pool. That reading is the routing defect above, not a throughput result. Arms at 64, 128 and 192 lanes were not completed.

The errors in these cells are 503s, not failures. The fill chain sheds load instead of queueing it without bound. The 8-lane arm's status histogram reads `{"200": 109, "404": 3, "503": 54}`. Shed load is reported beside throughput, because a rate that silently discards a fifth of the offered load is not a complete rate.

This workload and the admin-page workload above are different measurements. Do not divide one by the other.

Why one defect took the whole pool down: `catchUpOnce()` answers any refused record with `WITHDRAWN`. Readmission sets `CREATED`, and a `CREATED` lane needs a full 4.7 MB re-copy. A positional disagreement therefore gets the same response as database corruption. `autoScaleStep()` (`src/do/replica/pool.ts`) repairs one lane per alarm at a 4,000-row budget (`provisionLane`'s default). Eight withdrawn lanes take dozens of alarm cycles to return, and the primary spends those cycles copying instead of serving. The repair policy itself is unchanged. With every lane withdrawn, it has no lane to repair until readmission queues one.

#### Queue and Service Split

A replica pool removes queueing. It does not remove service time, so sizing needs the two separated. `/serve-stats` reports both under `lane`, and they differ in trust.

- `aheadMean`, `aheadMax` and `queuedFraction` are counts taken at arrival, with no clock in them. `ahead` is the quantity a second execution lane removes: requests waiting on a single-threaded object. It is the input to `arrival rate x service time / target utilisation`.
- `queueMsFloorMean` and `serviceMsFloorMean` are floors, and their names say so. The wall clock advances only during I/O, so a `Date.now()` delta taken around a synchronous `php._run()` contributes zero. A deployed cold fill once reported 117 ms for work that cost 1,398 ms of `cpuTime`. These durations count host crossings and nothing else, and they understate by all the pure compute between crossings. The absolute figures come from the client's clock and from `cpuTime` on a tail. The 1-to-2-to-4 curve is measured end to end from outside for this reason.

`tests/integration/replica/lane-timing.spec.ts` asserts the counts. It does not assert the durations are positive, because `serviceMs > 0` would confirm that the render did I/O, not that it took time.

#### Authenticated Render Path

Measured on a deployed worker with both levers on. Every response was marked `RENDER`, not `HIT`, so each sample is a genuine authenticated render.

| path              |    p50 |    p95 |    p99 |    min |
| ----------------- | -----: | -----: | -----: | -----: |
| `/` authenticated | 208 ms | 229 ms | 229 ms | 172 ms |
| `/user/1`         | 227 ms | 271 ms | 271 ms | 187 ms |
| `/admin/content`  | 330 ms | 433 ms | 433 ms | 274 ms |
| `/admin/people`   | 392 ms | 572 ms | 572 ms | 359 ms |

End to end from a client, n=20 per path after three warming requests. Client round trip to the colo is about 47 ms, measured separately against an endpoint that does no work, so server time is roughly 161-345 ms depending on the page.

These rows are the render path. They are not the median authenticated response. The table filters to `RENDER`, which removes the compiled-plan tier. That tier answers an authenticated page in the front worker with no object hop, measured at 0 ms median and 0 ms max, n=57, deployed. A visitor's median authenticated response on a site whose plan has compiled is therefore a plan hit, and 208 ms is the p50 of the requests that missed it. Quote the figures as "the authenticated render path," not "an authenticated page." The plan-hit share is unmeasured until a deployed site reports one through `coldOfTraffic` (see Cold Boot Share). A plan-tier share of 429 of 600 authenticated samples has no instrument in this repository behind it.

The measured figures are faster than the 467 ms service time used for sizing, which was derived across instruments and is pessimistic. Per-lane throughput runs from 2.9 req/s on a heavy admin page to 6.2 req/s on a light authenticated one, against the 2.14 the sizing table used. Pool sizes derived from 2.14 are therefore upper bounds. Latency and throughput both move; the sizing rule does not.

These figures assume a quiet object. A serveable object is not necessarily quiet. A fill batch can hold a Durable Object for 5,000 ms on free. Requests queued behind it wait that long. The name `fillBatchWallMs` is not in `src/`, and the 5,000 ms default belongs to `ALARM_DELAY_MS` (`src/do/levers.ts`), which may not be the same quantity. On the same site, data and build, `/admin/content` sequential n=12 read p50 2,742 ms while the alarm chain drained and p50 214 ms after it stopped. A fresh site read 305 ms on the same path in the same minute, which rules out accumulated state. The two databases differ by 10 sessions and 26 cache rows.

An arm read through a draining object measures the object's housekeeping and reports it as service time. The first curve run was taken that way: 1.38 req/s at N=1 against 3.91 and 4.17 per site at N=2 and N=4. A single object cannot be three times slower per site than the same object running beside three others, so the baseline was contaminated and the superlinear "12.08x of 4.00x" came from it. `perf-curve.mjs (no longer in the tree)` settles each object to zero queued pages and a stationary alarm count before each arm, and reports any alarm firings that happen during an arm.

A cold authenticated render throws Worker exception 1101 on this plan. It reproduced twice immediately after login, then returned 200 on every request once the object was warm. Eighty warm renders across four paths had zero failures. The anonymous path never reproduced it: it answered 403, then `HIT`, throughout. The failure is specific to the cold authenticated render, which pays 1,398 ms of boot before it renders anything. That is an argument for warming on by default. The exception text was not captured, so "exceeds a limit" is inference until a tail records it.

#### Replica-Safe Share of Authenticated Traffic

Ten authenticated admin paths were measured with every effect class instrumented: SQL, sequences, session, security state, files, mail, outbound HTTP, queues and alarms. A request that writes no row and sends one mail is not replica-safe, and a row count alone calls it clean.

Eight of ten paths are replica-safe. The two exceptions share one cause:

| path                    | effects                                       |
| ----------------------- | --------------------------------------------- |
| `/admin/config`         | `watchdog` 5 rows, `setAlarm`, 1 x `cfwFetch` |
| `/admin/reports/status` | `watchdog` 5 rows, `setAlarm`, 1 x `cfwFetch` |

Both are the advisories fetch failing on a cold object. Drupal logs the failure, the request queues for the next drain, and an alarm is armed to drain it. No dangerous class fired: no authoritative SQL, no sequence allocation, no session write, no security state, no file, no mail.

On this measurement, 80% of the authenticated workload is replica-safe. This is a measured share over 10 paths on one object, not a floor. A floor asserts that no further measurement can go below it, which requires the sampling and the classifier to be monotonic, and neither has been shown to be. A wider path set can contain a worse path. The oracle records what it observes, not what exists. It is not the product number.

The remaining 20% splits into two kinds, and only one is a limit:

| kind                       | meaning                                                    | what to do                        |
| -------------------------- | ---------------------------------------------------------- | --------------------------------- |
| bootstrap-only             | writes only because something has not been established yet | establish it, then re-measure     |
| intrinsically primary-only | writes authoritative state as its purpose                  | route to the primary, permanently |

Both current exceptions look bootstrap-only, and neither is confirmed. They share the cold-object advisories fetch. On an object whose fetch cache is warm, the same paths write none of it. That points to a state precondition, not an intrinsic write. Seeding the cache at admission would move both paths into the eligible set. These paths are not measured as primary-only and are not hard-coded that way. Classifying a bootstrap cost as an intrinsic one permanently pins a routable path to the primary for a reason that no longer holds.

`src/ops/mutation-oracle.ts` records what a request does. The runtime guard refuses it. A replica must not learn what a request does while it serves that request to a user. `eligibilityRate()` scores only profiles whose instrumentation was installed. An unarmed oracle observes nothing and reports nothing, which looks the same as a clean request. The first census run tripped that control and refused to score, which caught the oracle calling `php` instead of `php.binary`.

#### Shared Boot Image

folio v1 (`@gmitch215/folio`) measured a baked after-render heap cutting a Drupal cold boot on the copy of this host at commit `f902595cc`. Those figures are folio's published numbers, not this repository's. First request of a fresh matching site: 3,822 to 1,035 ms of `cpuTime` (n=4 per arm, paid account, PHP 8.5.12). A serve after a drop: 989 to 555 ms (n=4).

This repository runs the image as `BOOT_IMAGE`. It is on unless set to `0`, which disables it (`src/do/boot/image.ts`). A bake takes every 64 KiB page that differs from the heap at the point a restore writes into, along with the descriptors and the vrzno handles the heap names. The object reads the image back through its own `ASSETS` binding in 2 MiB files. Each page is checked against a stored hash before any byte of its file lands.

Local workers pool, 2026-10-23. The pack image was 762 pages (49.9 MB) asking for 1,375 pages of memory. The claimed image was 487 pages (31.9 MB) asking for 1,320. A site restored from the pack image renders `/`, `/user/login`, `/user/register`, `/filter/tips` and `/node` equal to a plain boot, after normalising the ids a render invents: views and form ids, the permissions hash and the form selector. It reads fewer rows on its first render than the control, which shows the heap was used, not a plain boot that happened to match. On a local `wrangler dev` with the real assets binding, one fresh unclaimed site's first request took 1,474 ms plain and 351 ms from the image (n=1, equal 12,232 bytes, apply 42 ms, rekey 2 ms). That is a single pair on a laptop.

Deployed, paid account, 2026-10-23. Two throwaway workers on one tree ran claimed sites with `SITE_WARM=0` and `RETAIN_INTERPRETER=0`. The arms ran at the same time. Each round sent one request for a path nothing had stored (`/node?r=...`, a miss that renders) after 60 s idle. Eight rounds per arm, with `x-cfw-inline-boot: 1` required for a round to count. One control round came up warm and is excluded, so n=7 per arm. The image arm reported `claimed image, context equal, config reset`, 487 pages in 16 files. An object's `cpuTime` for a round is its fetch plus the alarm the request queued behind, because the platform charges the boot to the alarm. Reading the fetch alone gives 580 ms against 17 ms and would call the image a 97% saving.

| arm     | object cpuTime, median (min to max) | fetch + alarm medians | wall, median |
| ------- | ----------------------------------- | --------------------- | ------------ |
| control | 2,527 ms (2,269 to 2,967)           | 580 + 1,765           | 3,974 ms     |
| image   | 1,105 ms (1,010 to 1,264)           | 17 + 1,082            | 2,454 ms     |

The image cut object `cpuTime` by 56.3% and wall time by 38.2% per cold round. The ranges do not overlap. Every invocation in both arms ended `ok` with no memory reset. The `canceled` rows are the driver's own disconnects, equal across arms. The 1,422 ms difference is the figure to use. The 56.3% is that difference over a total that includes work the image does not touch. Limits: one worker per arm, the levers were not swapped, so a placement effect is not excluded, and the page is a miss render on a stock claimed site with no content. Folio's first-request figure (72.9% of `cpuTime`) is for a fresh unclaimed site, which this run did not drive.

Three controls, each run by removing the step that serves it. With the config reset off, all six claimed-site cases fail. With the settings re-read off, the salt read before any request is the bake's. With cache collectors left alone, a menu link added after the bake shows without its active trail. Two steps were written first and then deleted as unneeded: a checksum-provider reset, which the per-request resetter already does, and a `State` reset, which the collector reset subsumes.

Core's `CacheCollector` holds what it computed and writes it at `destruct()`. A restored heap holds the bake's un-persisted collector state. The first request's resetter wrote that state into the new site's cache under the new site's current tag checksums, so the stale entry validated. A tag counter cannot tell two sites with the same save count apart, so no checksum would catch it. A heap restored from any warm interpreter inherits that interpreter's hazards. The test that found the defect had to render a page before the edit, because a page cached before an invalidation is what a stale entry hides behind.

Not measured: the deployed cost of the pack image and of either image on a first request to a fresh site; the share of real sites and cold boots that match an image; the claimed image on a site with content, installed modules or a theme changed beyond the five edit classes above; and the memory charge of the larger boot memory on a fresh isolate. A deployed memory is charged in full. folio measured the 1,322-page memory at 40 MiB less headroom than the 1,024-page one. `docs/configuration/index.md` lists the keys and refusals.

A stale image fails silently. `heapGeneration()` includes the interpreter's identity (the pinned wasm's sha256 and its initial pages), so a pin bump cannot restore a heap taken under another layout. Two checks stand in front of a stale image. `bun run build:local` has a `bootimage` step (`scripts/build/local.ts`) that reruns the bake when a published index names another interpreter than `.interp/php8.5.tuned.wasm`. `scripts/refresh.ts` runs the same bake after a repack. `tests/integration/heap/boot-image.spec.ts` plans a freshly migrated site and a freshly claimed one against the published indexes, and fails with "rerun `bun run assets:drupal:bootimage`" when they disagree. The rebaked pack image is 782 pages (51.2 MB), asking for 1,390 pages of memory. The rebaked claimed image is 498 pages (32.6 MB), asking for 1,363.

A site restores an image only when its module set and the rest of its context equal the bake's. A site with its own modules boots plain, so the images serve stock sites. A restored boot starts at the image's memory, not 1,024 pages. That trades the headroom figure above for CPU. The cost on a large stock site is not measured. A self-hosted box carries no image and boots plain.

The gate found two restore defects and two false alarms. On 2026-11-23 the full gate on paisley-park failed 19 workers tests that pass with `BOOT_IMAGE=0`. Locally, the same 15 spec files failed 19 with the image on and passed 125 of 125 with it off. Most of the failures pin a plain boot's numbers: start memory 1,390 pages against 1,251, bridge crossings, rows per fill and statement counts. Four are behaviour on a claimed site restored from the `claimed` image, where the config-reset restore differs from a plain boot:

- A deputy without the owner tier gave its own account the owner role through the account form and through a direct save. `userPresave` in the drupflare module's `OwnerTier` did not revert it, while `rolePresave` still refused the permission (`owner-tiers.spec.ts`).
- A site that selects the GD toolkit by hand built no image derivative (`image-toolkit.spec.ts`).
- An uploaded theme was not rediscovered (`modify-upload.spec.ts`).
- The subsystem replay found `cache_contexts_manager` already initialised (`render-plan-arms.spec.ts`).

The owner-role case was a privilege escalation. The restored heap kept the bake's last request (`/user/login`, route `user.login`) on the request stack. During the claim, `OwnerTier::actorMayGrant()` saw a routed anonymous actor, so `rolePresave` stripped the owner permission from `drupflare_owner` itself. Probed on both boots, the restored owner role held two of its three permissions and `carryingRoles()` named only `administrator`. The plain boot held all three, on both roles. The claim pops every request before pushing its own. The rekey has a `requests` step that leaves the stack and `router.request_context` as a plain kernel boot leaves them.

The uploaded theme was the second defect. The restore brought back the bake's `extension.list.*` memos. Those memos key on enabled modules, not on files an upload adds. An `extensions` step clears the memos without touching persisted caches. Each fix has a restored-boot test that asserts the image was used and fails without the fix (`owner-tiers.spec.ts`, `modify-upload.spec.ts`).

The other two are not restore defects. GD saves failed on any interpreter that had rendered. Once the stream wrappers registered, `FileSystem::chmod('public://...')` reached `CfwFileStreamWrapper::stream_metadata()`, which refused every call. Drupal treats a refused chmod as a failed save. A plain boot passed only because it had no wrappers yet. The wrapper accepts `chmod()` and `chown()` as no-ops, since the store has no modes or owners. `touch()` creates a missing file, so GD and image styles save on a warm site. The same unregistered wrapper made the `files.record_cap` contract vector read false on a plain boot. The file store already splits a file into 200,000-byte rows, so the vector registers the wrappers itself and expects true. The subsystem replay forbids services that already exist, which a restored heap has by construction. A restore therefore boots plain, as do the specs that pin plain-boot numbers.

A property diff of every initialised service compared the restored claimed boot against two plain boots, with the pair of plain boots as the noise control. The script ran 14 dump points: an owner adds a content type with a field, changes config, grants a permission, and renders anonymous and owner pages. It found four more stale states, each fixed in the rekey with a restored-boot test that fails without the fix:

- Entity definition memos (bundle info, field definitions and maps, display modes, typed data, entity handlers, the block and menu plugin managers) held the bake's values. A node page and `/admin/content` answered 500 with a `FieldException` on a site whose owner had added a field. A `definitions` step clears the memos and leaves persisted caches alone.
- `configFactory()->reset()` left services holding the bake's config objects. Page `max_age` read 300 against 3,600 configured. The `config` step reloads each cached object in place from active storage.
- Every `MemoryBackend` bin is cleared, not only the drupflare bins, because `cache.access_policy_memory` kept the bake's anonymous permissions.

After the fixes, anonymous pages are byte-equal to a plain boot. Owner pages differ by one byte, as two plain boots do (random element ids). This is equality on what the script exercised, not a proof. Config entity types the script did not touch (views, image styles, filter formats, workflows), handlers injected at container build, and one read where the cached config storage returned the bake's value are open. Gating the claimed image on a digest of the config entity rows would close that class. The general claim is not proven. A restored heap holds 470 initialised services against 17 after a plain boot, and only the state these specs touch is reset. Plugin managers, entity type and field definitions, the theme registry and library discovery are not compared.

#### What a Replica Buys

A replica raises how many pages run at once. Most of a page's latency is queueing, not service. Little's Law on the same arms:

| replicas | conns | total req/s | per replica | **service time** | p50 residence | queueing |
| -------: | ----: | ----------: | ----------: | ---------------: | ------------: | -------: |
|        1 |    48 |        91.4 |        91.4 |     **10.94 ms** |        528 ms |   517 ms |
|        2 |    96 |       187.7 |        93.9 |     **10.66 ms** |        499 ms |   488 ms |
|        4 |   192 |       288.9 |        72.2 |     **13.85 ms** |        526 ms |   512 ms |
|        8 |   384 |       523.2 |        65.4 |     **15.29 ms** |        543 ms |   528 ms |

Service time is one over per-replica throughput. Residence is what a client observes. 97% of the observed latency is requests waiting behind each other, which is the latency a pool removes.

Per-replica service time is flat through N=2 (10.94 to 10.66 ms) and rises 27% at N=4 and 40% at N=8. The 4-to-8 shortfall is therefore each object slowing as the pool grows, not the load generator and not the ideal-to-actual ratio. The rise points at placement or account-level contention. Per-object `cpuTime` and Durable Object identity are needed to settle it.

Sizing is a division:

```text
replicas = peak concurrent authenticated req/s / per-replica req/s
```

Per-replica throughput is one over service time. The synthetic burn ran at 10.9 ms. A Drupal authenticated render does not:

| authenticated render | service time | per-replica req/s |
| -------------------- | -----------: | ----------------: |
| neither lever        |     3,391 ms |              0.29 |
| warm only            |     2,127 ms |              0.47 |
| both levers          |      ~467 ms |              2.14 |

At 2.14 req/s per replica, 32 replicas serve about 68 authenticated renders per second, sustained. That sizes a large site. A busy editorial Drupal site runs 1-5 req/s, which is 1-3 replicas. The 467 ms figure is derived across instruments, so treat its row as an order of magnitude. The synthetic 91.4 req/s is not a Drupal capacity number. The arithmetic does not support 32 as a default.

#### Replicas Against a VPS Lane

A PHP-FPM worker and a replica are the same unit, one execution lane. The comparison is lane for lane. Queueing delay is `(C / N - 1) x service_time`. The table uses the measured service times above and a 200 ms native PHP render. That render time is assumed, and it is the weakest number in this section.

| pool | neither lever | warm only | both levers | VPS lane (assumed) |
| ---: | ------------: | --------: | ----------: | -----------------: |
|    1 |       70.50 s |   42.54 s |      9.34 s |             4.00 s |
|    2 |       35.25 s |   21.27 s |      4.67 s |             2.00 s |
|    4 |       17.62 s |   10.63 s |      2.33 s |             1.00 s |
|    8 |        8.81 s |    5.32 s |      1.17 s |             0.50 s |
|   16 |        4.41 s |    2.66 s |      0.58 s |             0.25 s |
|   32 |        3.52 s |    2.13 s |  **0.47 s** |             0.20 s |

At C = 20 concurrent authenticated requests.

The sweet spot is N equal to peak concurrent authenticated requests. Queueing reaches zero at N >= C, and the row goes flat. At C=20, 32 replicas and 20 replicas give the same page. The right number is the site's own peak concurrency, not a constant.

Per lane the VPS is faster. It serves 2.14 renders/sec against the 5.00 assumed for a VPS lane, a 2.3x deficit. Throughput parity with an M-worker FPM pool therefore needs about 2.3 M replicas. A shorter service time closes the gap, not more replicas. The two levers already moved per-lane throughput from 0.28 to 2.14 renders/sec, a 7.6x move.

### Replica Cost

#### Page View Counting

`serve_requests` ran an unconditional `INSERT ... ON CONFLICT DO UPDATE` on both serving lanes, outside the `shouldFlushMeters()` gate that the daily meters use. Against the 10,869 rows/day windowed budget that bound serving, that write limited serving to about 10,869 views/day, against the 100,000 Worker requests/day the tier is sized for. The per-view write is the defect, and the fix removes it.

Page hits accumulate in memory and fold into one row every 50 views or on the meters' interval, whichever comes first. The threshold bounds what an eviction can lose. The interval is what a quiet site relies on. Removing the per-view write is a 9.2x reduction in the rows that bound serving. The counter the comment described as in-memory was writing a row.

| replaced behaviour                                                                                     | measurement                              | mechanism accepted                                                      | date                |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ----------------------------------------------------------------------- | ------------------- |
| Each view wrote `serve_requests`, which the comment beside it said was kept in memory and never a row. | Serving bound at about 10,869 views/day. | Accumulation in memory, folded every 50 views or on the meter interval. | Not dated in source |

#### Four Counters in One Row

`src/ops/meters/day-meters.ts` packs the daily counters, among them `serve_requests`, `rows_written`, `do_requests` and `encounters`, into one dated `cfw_meta` row. Writing them as four rows cost four rows per flush. The packed row costs one. An idle warming tick's flush goes from 2 rows to 1, and a trafficked site's flush goes from 4 to 1. `config/quotas.yml` sets `rowsPerMeterFlush` to 1. Warmed-site rows per day are 12,240, and 10,896 once the checkpoint left its flat 60 s clock.

`serveTotal` is a lifetime figure inside the daily row, so `/serve-stats` reports the same quantity as before. The four keys are still read while a day has no packed row. An object upgraded mid-day therefore keeps the counter its degrade guard reads.

| replaced behaviour                                                                                                                                       | measurement                                   | mechanism accepted              | date                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------- | ------------------- |
| The folding of the alarm was assumed to fold the rows too. The inline comments read "folded in the same firing, so the counter costs no row of its own". | A flush on a trafficked site wrote four rows. | One packed dated row per flush. | Not dated in source |

#### Armed Fill Alarm Memo

`armFillAlarm(delayMs = 1)` (`src/site-do.ts`) compares against an in-memory note of when the alarm this object last set is due, so it needs no await. Each `setAlarm()` charges one row, and the callers are the hot ones: an aged-page serve, every deferred HTTP call inside one render, and the mail queue. A twelve-path burst charges 12 alarm rows before the guard and 1 after, falsified both ways in `tests/integration/fill/warm-alarm-cost.spec.ts`.

Every `setAlarm()` in `site-do.ts` records the note. Without that record, a keep-warm re-arm 240 s out would leave a pending +1 ms alarm believed, and the next MISS would sit behind the wrong alarm for four minutes. A note lost to hibernation costs one extra arm and never a missed one.

| replaced behaviour                                                                                  | measurement                      | mechanism accepted               | date                |
| --------------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------- | ------------------- |
| The docblock said a burst costs one alarm row. The `setAlarm` on the next line ran unconditionally. | 12 alarm rows per 12-path burst. | Guard on the in-memory due time. | Not dated in source |

#### Cold Boot Share

`coldOfTraffic` (`src/ops/cold/encounter.ts`) is the cold-boot share against every request made for the site. `coldOfObject` is the share against requests that reached the Durable Object. A plan hit, an isolate memo hit, a `caches.default` hit and a KV page read return from the front worker. Measured, the edge tier alone answers 82% of anonymous traffic.

The front worker counts what it answers per isolate, per site. It reports the count under `x-cfw-absorbed` (`ABSORBED_HEADER`) on the next request that hops anyway, at no extra request. `coldOfTraffic` is null until something has been reported, and it is also null while `absorbed` is 0. A front worker too old to report and a site with nothing absorbed would otherwise read the same. An isolate that dies before it hops loses its count. That biases the denominator down and the share up, which is the direction a missing reading has to fail in.

| replaced behaviour                                                                                                                      | measurement                                                                                           | mechanism accepted                                                                     | date                |
| --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------- |
| `coldOfAll` divided cold boots by requests that reached the object, under a docblock that promised every request the front worker sees. | The edge tier alone answers 82% of anonymous traffic, so the published share read several times high. | `coldOfObject` and `coldOfTraffic`, with the front worker reporting absorbed requests. | Not dated in source |

The authenticated-render mixture is unmeasured until a deployed site reports `coldOfTraffic`.

#### Free Warmth Ceiling

Durable Objects are available on free, SQLite-backed, with unlimited objects per class. Free bounds how many objects are kept hot, not how many replicas exist. Warming spends the same daily meters that serving does.

Measured per warmed object per day: 10,800 Durable Object requests and 13,680 rows. The rows are 10,800 `setAlarm` rows plus 1,440 meter flushes at 2 rows each. The flush row count is the figure before the packed counter row (see Four Counters in One Row). Rows bind first. The table below prices the pool at 13,680 rows per warmed object. Against free's budgets that is 10.8% of the 100,000 daily requests (10,800) and 13.7% of the 100,000 daily rows (13,680), after the fix that cut a firing from 3 rows (32,400 a day, 32.4%) to 1; one firing costs 23.3 ms of wall time (252 s a day) and 2.9e-3 GB-s (31.4 GB-s a day, 0.24% of 13,000).

|      warmed objects | requests/day |   rows/day | inside free?         |
| ------------------: | -----------: | ---------: | -------------------- |
| 2 (primary + 1 hot) |       21,600 |     27,360 | yes                  |
|                   4 |       43,200 |     54,720 | yes                  |
|               **7** |       75,600 | **95,760** | **yes, the ceiling** |
|                   8 |       86,400 |    109,440 | no, 9% over on rows  |

| replaced figure                                            | measurement                                | mechanism accepted              | date                |
| ---------------------------------------------------------- | ------------------------------------------ | ------------------------------- | ------------------- |
| Ceiling of 9 warmed objects, from the request meter alone. | Rows bind first. The ceiling is 7 objects. | Rows and requests both checked. | Not dated in source |

A cold replica costs nothing. It arms no alarm, serves no request and is not billed for duration while it hibernates. The pool size and the hot count are therefore separate numbers. Free's shape is a small hot pool plus cold burst capacity:

```text
primary        hot
replica 0      hot
replica 1..N   cold, woken on sustained contention, hibernating again after
```

A cold replica trades the 1,398 ms boot on its first request for an extra independent execution lane on every request after it. That suits a burst tier and does not suit a latency floor. A replica count belongs in configuration, with a hard maximum and a separate hot-pool target, and it is demand-driven, not fixed. Free's always-hot maximum is 7 objects in total. Its cold pool is bounded by the daily request budget it spends when used, not by its size.

The row meter is a cliff, not a throttle. Spending it stops the whole namespace for the rest of the UTC day. Every route on every site answers `error code: 1101` with none of the worker's own headers. The tail records `Exceeded allowed rows written in Durable Objects free tier.`, thrown from `ensureMigrateTable()` inside `alarm()`. `/serve-stats`, `/heap` and `/health` all answer 1101, so the diagnostics go down with the outage. This was reached by provisioning sites and driving load, which is a measurement session. The cliff itself does not depend on that.

#### Lane Rows Cost

Replication writes every primary row again on each lane, so a pool of N costs N+1 rows per change. Rows written is the meter that regeneration shares with everything else. An 8-lane pool reaches that ceiling nine times sooner than a single object. Rows are also the dominant Durable Object cost line on paid. Requests, duration and storage are not close to it.

The pool is therefore a lever for read-heavy sites and a penalty for write-heavy ones. `laneTarget()` (`src/ops/replica/demand.ts`) scores read contention only. That is correct for what it measures and incomplete as a sizing rule, because a write-heavy site can be told to grow a pool that costs more than the queueing it removes. Sizing against the write rate is not built. `REPLICA_MAX_LANES` is the manual bound. The code caps it at 32.

A lane provision is a full database copy, about 4.7 MB. Re-driving a measurement after a fix re-pays that copy for every lane. Freeze the build before measuring a pool, and price a scaling ladder by lane count before provisioning it.

#### Hot Pool on Paid

Warming N+1 objects at 8 s per month, against 1,000,000 included Durable Object requests and 50,000,000 included rows:

| replicas | requests/mo | rows/mo | duration | **total** |
| -------: | ----------: | ------: | -------: | --------: |
|        3 |      1.30 M |  1.64 M | 118 GB-s | **$0.05** |
|        7 |      2.59 M |  3.28 M | 236 GB-s | **$0.24** |
|       15 |      5.18 M |  6.57 M | 452 GB-s | **$0.63** |
|       31 |     10.37 M | 13.13 M | 934 GB-s | **$1.41** |

Rows stay inside the included 50 M at every size, so requests are the only line that bills. Cost does not decide the pool size on paid. Thirty-two replicas kept permanently hot cost under two dollars a month. Measured queueing relief and replica utilisation should decide the size.

| replaced behaviour                                | measurement                                                                                                                                                                                                                                                      | mechanism accepted                                                                          | date                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------- |
| The 4 and 8 arms read as free-plan rate limiting. | 1,438 of 2,880 requests failed at N=2, and the run did not capture the status, Cloudflare error code or account usage. Cloudflare documents no general requests-per-second limit on Workers. Free's 100,000/day request quota answers Error 1027 when exhausted. | Rate limiting withdrawn. The topology question is answered by the 15.19x at 16 lanes above. | Not dated in source |

#### Cost Crossover Against a VPS

Priced on Workers Paid ($5/mo, 10 M requests included, then $0.30/M), Durable Object requests (1 M included, then $0.15/M), and Durable Object rows (50 M included, then $1.00/M). Each warm authenticated render writes 9 rows, measured. The hot pool is sized to a peak of 10x average.

| views/month | authenticated | hot objects |  drupflare | $40 VPS |
| ----------: | ------------: | ----------: | ---------: | ------- |
|     100,000 |           10% |           2 |  **$5.00** | wins    |
|   1,000,000 |           10% |           2 |  **$5.00** | wins    |
|  10,000,000 |           10% |           3 |  **$5.15** | wins    |
|  50,000,000 |           10% |          10 | **$18.09** | wins    |
| 100,000,000 |           10% |          19 |     $82.07 | loses   |

The crossover against a $40/month VPS is about 67 million views a month, or about 26 views/sec sustained. Below it the architecture costs less. Above it the per-request meters overtake a fixed monthly box.

The low end is flat because anonymous traffic never reaches an object. A small site's bill is the Workers base fee. A VPS pays for peak capacity 24 hours a day whether or not anyone visits.

Latency does not favour this architecture. Unqueued, a VPS lane answers an authenticated render faster than a replica does. Replicas remove queueing and do not make a lane faster. The architecture wins on latency for the cached anonymous page, which the edge answers. A VPS cannot match that without a CDN in front of it.

#### Geography

Every localhost comparison in this report gives the VPS a visitor in its own datacenter. `scripts/measure/delay-proxy.mjs` puts a delaying proxy in front of the VPS arm so its connection pays a network. Distances are Azure's published P50 round-trip inter-region figures, 30-day window ending 2026-07-30. The source table was not read from this repository.

| injected round trip | VPS weighted p50 | edge weighted p50 |  ratio | verdict            |
| ------------------: | ---------------: | ----------------: | -----: | ------------------ |
|                   0 |          14.8 ms |            9.9 ms |  1.50x | one p95 regression |
|                  40 |          56.5 ms |            8.9 ms |  6.35x | `viable: true`     |
|                  82 |         100.2 ms |            8.9 ms | 11.32x | `viable: true`     |
|                 200 |         218.0 ms |            9.4 ms | 23.09x | `viable: true`     |

Three replica lanes, traffic-weighted across the workload mix, with zero regressions on the three network arms. The edge figure barely moves, because the term being added is one a single-region host pays and an edge network does not.

The proxy delays each flight, not each TCP chunk. A chunk arriving within 5 ms of the previous one is forwarded without further delay, because a real path pipelines segments. The same cell reads 106 ms at 40 ms injection, which is its 66 ms of service plus one round trip. The per-chunk version charged each chunk a full round trip, so a large response paid that round trip N times over.

| replaced instrument                                                       | measurement                                                                                                                                            | mechanism accepted                           | date                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- | ------------------- |
| Per-chunk delay, which the docblock called "exactly as a real path does". | `auth-admin` on the VPS arm read 627 ms at 40 ms injection and 1,454 ms at 82 ms, more than the 42 ms difference explains. Ratios were 6.61 and 12.78. | Per-flight delay. Ratios are 6.35 and 11.32. | Not dated in source |

Two limits go with these figures. The proxy delays data, not the TCP handshake, so a real first visit pays a handshake and a TLS round trip this does not model. The edge arm stays on localhost and pays no network of its own. Cloudflare's published real-user measurement, dated 2026-09-26 across the top 964 networks, puts median connect time at 49 ms including the last mile. The last mile is paid by both arms and cancels out. The distance to the origin does not.

## The Interpreter Build

The shipping variant is **`long64`**: 64-bit `zend_long` on 32-bit pointers, so `PHP_INT_SIZE` is 8. `interp.lock.json` names `long64` as the variant. The artifact the pin names is covered in The Interpreter Pin below.

`Zend/zend_long.h` sets `ZEND_ENABLE_ZVAL_LONG64` from compiler predefines and derives `SIZEOF_ZEND_LONG` from it. Neither `configure.ac` nor `Zend.m4` mentions either macro, so a `-D` on the command line stands and there is no generated header to patch. `Makefile:209` clears `EXTRA_CFLAGS` after the rc is included, so the flag is passed as a make variable rather than in the rc. The ABI stamp treats it as its own ABI, because every object differs.

The table below has no method, n or date of its own. The 2026-09-07 re-measure under it is the only dated reading of these arms.

|                        | wasm32      | **long64**      | wasm64     |
| ---------------------- | ----------- | --------------- | ---------- |
| `PHP_INT_SIZE`         | 4           | **8**           | 8          |
| raw wasm               | 12,218,393  | **12,234,574**  | 12,563,711 |
| zstd -22               | 2,659,133   | **2,671,380**   | 2,720,787  |
| auth peak              | 108,724,224 | **113,770,496** | ~129 MB    |
| linear-memory headroom | 24.31 MiB   | **19.50 MiB**   | 5.00 MiB   |
| blended CPU vs wasm32  | 1.000x      | **1.001x**      | 1.030x     |

long64 buys the same capability as wasm64 for 21x fewer raw bytes, 5x fewer shipping bytes and 3.9x the heap margin. The headroom row is linear memory, and the comparison uses that basis. The whole-isolate figure for a serving object is 87.0% of ceiling, measured in another section of this report.

The CPU figures sit inside a self-control. `bun run measure:abi-control` loads one binary as two arms, so any reading other than 1.000x there is the harness's resolution. The control reads **1.005x** in the table and 1.008x in the 2026-09-07 re-measure. Arms must be interleaved. Run in series, machine contention inverts the result.

**Re-measured 2026-09-07.** Control 1.008x; long64 **1.001x**; wasm64 **1.027x**.

long64 against wasm32 is unresolvable by this instrument. The two cases outside the control's range, `floatmath` at 0.956x and `packed` at 1.088x, are not mechanisms either ABI touches. The cases that would move if the ABI mattered read 1.047x, 0.997x and 0.999x. `floatmath` is attributed to post-rebuild code layout (inferred).

wasm64's 2.7% is real and sorts by mechanism. Compile is +10.6% and boot is +11.1% for a module 345,318 bytes larger. Then `preg` +9.0%, `sort` +8.3%, `objects` +4.9% and `hashwrite` +4.6%. These are the pointer-and-hash-traffic cases, which is what a wider pointer would cost (inferred).

The TAILCALL precedent is the same kind of case: 10.6% faster on this bench and 0% on a Drupal render, because a render is bound by pcre, the host bridge and container construction. So 2.7% bounds what wasm64 would cost a render. It does not predict that cost. The size spread across all three arms is 0.5% of the 64 MiB ceiling, so size does not decide between them.

wasm64 stays closed on the 5.00 MiB of heap margin plus the measured CPU. wasm32 stays closed on `PHP_INT_SIZE`, which one dependency's `php-64bit` constraint has taken a whole site down over.

`PHP_INT_SIZE` 8 does not fix the JSON bridge. `PHP_INT_MAX` crosses back as `9223372036854776000`, because a JSON number is a double. PHP can hold values the bridge mangles. `src/db/wide-integers.ts` solves the SQL half. Anything else that crosses a wide integer must cast to a string first.

### The Growth Step

Emscripten emits `MEMORY_GROWTH_GEOMETRIC_STEP` into `_emscripten_resize_heap` as a JavaScript literal. The `.wasm` carries no growth policy, so re-emitting the glue produces any step without a rebuild. `scripts/measure/growth/glue.ts` sets the step through `stepFor()` at the resize site (line 203), and `growth/ladder.ts` drives the arms.

`newSize = align(max(demand, oldSize * (1 + step)), 64 KiB)`, so the peak is a step function of the step: flat across a range, then a jump. A smaller step is not reliably a lower peak. A step that undershoots on its first grow grows again, and the second rung compounds above where a larger single rung landed.

`stepFor()` is per-ABI: **0.01 on long64** (`SHIPPING_STEP`) and **0.08 on wasm32**. Applying wasm32's step to long64 makes it grow twice and peak at 117,440,512. That reads as the ABI's cost and is the mistuning's.

| claim               | superseded by                                                                 | date       |
| ------------------- | ----------------------------------------------------------------------------- | ---------- |
| long64 step of 0.13 | 0.01 (`SHIPPING_STEP`), decided on client-visible failures in the heavy drive | 2026-09-29 |

Score a step against the **authenticated** render. The render column alone is identical on every arm, and the peak lives in the auth column. A render grows the heap on no arm, which follows from opcache being off.

Margin is the fourth metric, and it overrules the Pareto frontier. What headroom, grow events, bytes copied and spare events do not measure is how far the rung sits above a demand that moves. The authenticated demand is bimodal by one page and drifting up (open: the source of this reading is not recorded).

### A Smaller C Stack, Blocked on String Arguments

php-wasm links with `-s TOTAL_STACK=32MB`. folio measured 35 to 37 MiB of every workload's linear memory as never touched, nearly all of it in that band (undated). The stack cannot shrink on its own, because a wasm C stack has no guard page. An overflow writes downward over static data in silence.

phasm's `src/stack-guard.mjs`, a binaryen pass, inserts `if (sp <u limit) unreachable` before every lowering of the stack pointer. It adds 12,977 checks to the shipping binary for 1.30% more bytes. `STACK_SIZE=` and `STACK_GUARD=1` in an rc file apply it in the build. On a binaryen fixture, an unguarded overflow overwrites static data, and a guarded one traps with the data intact.

**Measured 2026-11-22 on paisley-park, guarded 4 MiB and 8 MiB builds of the long64 rc.** A depth probe recurses through `array_map`, then asks the instance for one more answer:

| build                              | 2,500 levels | 3,000            | 4,000 and beyond | after the failure    |
| ---------------------------------- | ------------ | ---------------- | ---------------- | -------------------- |
| shipping, 32 MiB                   | ok           | ok or V8's limit | V8 `RangeError`  | the instance answers |
| control, 32 MiB from the same tree | ok           | ok               | V8 `RangeError`  | answers              |
| guarded 4 MiB                      | ok           | guard trap       | guard trap       | answers              |
| guarded 8 MiB                      | ok           | ok               | V8 `RangeError`  | answers              |

The table reads V8's native stack limit as binding before 8 MiB of C stack, and 4 MiB of C stack gives up depth between 2,500 and 3,000 levels (inferred from the table).

Against the full worker gate, with the unguarded control built from the same tree to separate the tree's changes from the stack's, both guarded builds fail six tests the control passes. Five of them, in three specs, pin the 32 MiB layout and read the saving itself: a render that does not grow memory past 64 MiB, an install that starts below 80 MiB, and authenticated headroom above 48 MiB. The sixth is a real defect. A WordPress outbound test traps in `stackAlloc`. Emscripten's `ccall` copies every string argument onto the C stack, so `php._run()` with code larger than the stack overflows it.

The shipping build has the same defect further out. A script longer than 32 MiB writes past the unguarded stack. A 40 MiB script on the shipping tuned interpreter ends in `memory access out of bounds` (local Node, 2026-11-22). The tuned glue copies a string argument longer than 64 KiB (`HEAP_STRING_MIN`, 65,536 bytes) to the heap with `_malloc` and frees it when the call returns, the same lifetime the stack copy had. The same 40 MiB script prints its length, and the instance answers the next run (`heapStringArgs` in `scripts/measure/growth/glue.ts`, pinned by `tests/node/growth-glue.spec.ts`). The wasm64 experiment keeps the stack copy, because its `ccall` passes BigInt pointers.

Neither stack size is in the long64 rc. The five layout tests change with the pin that carries one (the rc is in the phasm sibling; see stale list).

### The Allocator and opcache

**opcache is off.** `file` mode wrote 2,346 `.bin` files and 32,141,312 bytes into MEMFS while `opcache_get_status()` reported opcache disabled. `file_cache_only=1` turns the shared-memory backend off, and that API answers about the backend. `shm` does accelerate and puts its arena in linear memory, reaching 191.25 MiB against a 128 MiB cap, so it cannot ship. `off` renders within 1 ms of `file` at n=5 and frees 5,046,272 bytes of linear memory plus 32,141,312 bytes of MEMFS.

`OPCACHE_MODE` is the seam. Its modes are `file`, `shm`, `off` and `pack`, and the default is `off` (`src/runtime/opcache.ts:24`). The env var is declared in `src/env.ts`. The KV override path is not traced (open).

**A cache baked at pack time is read. It cuts CPU and does not reliably cut wall.** `pack` mounts a layer that `scripts/bake/opcache.ts` captures from the `file` arm: 1,839 scripts, 8,581,446 bytes. Measured 2026-09-25 on two deployed paid workers, one cold first render per minute, with the levers swapped between the two deploys:

| run     | object cpuTime, `pack` | object cpuTime, `off` | visitor wall p50, `pack` | visitor wall p50, `off` |
| ------- | ---------------------- | --------------------- | ------------------------ | ----------------------- |
| first   | ~820-1,020 ms          | ~1,800 ms             | 1,482 ms                 | 2,291 ms                |
| swapped | 1,204-1,524 ms         | 1,636-2,236 ms        | 2,341 ms                 | 2,286 ms                |

CPU is the per-minute p90 from `durableObjectsInvocationsAdaptiveGroups`. Wall is n=8 per arm. The first run's wall gap belongs to the deploys. The layer adds its full size to the isolate estimate, 121.7 MB against 113.2 MB after one render, of a 134.2 MB ceiling. It stays opt-in for that reason. `validate_timestamps=0` never checks a cached script against its source. The descriptor records the driver digest and the locked versions it was baked from, and the mount refuses a mismatch.

`USE_ZEND_ALLOC=1` is built as an arm and refused. It costs **2.66x the heap** (authenticated peak 342,294,528 bytes against a 134,217,728 byte limit). It also prints `munmap() failed: [28] Invalid argument` into PHP's output stream, so in a render that text is prepended to the HTML. `emmalloc` costs +196,608 bytes on the binding workload (undated).

The message was traced on 2026-12-26: Zend trims a chunk's head and tail with a partial `munmap`, which Emscripten refuses, so each chunk leaked. Allocating chunks with `posix_memalign` fixes it, and `memory_limit` is then enforced and `memory_get_usage()` reads live. The arm is still refused. On a 150,000-row workload its linear memory reached 886.56 MiB against 239.12 MiB for a same-source control, one run each on paisley-park. An authenticated render was not measured.

`IMPORTED_MEMORY` clears its precondition, because JavaScript owns the `WebAssembly.Memory`. It then fails on the next one. The module carries 15,619 data segments, every one ACTIVE, writing 3,011,834 bytes during instantiation. Pre-filling therefore splits the restore phase and leaves it in place.

`tests/node/interp/abi-arms.spec.ts` pins the import/export shape and segment count for all four arms.

**Sharing the stack pointer with a side module costs 3.4% imported and 8.3% exported.** A side module imports `env.__stack_pointer`, so an in-process extension needs the host's own global. Exporting that global stops the linker from proving it module-private. phasm's `import-stack-pointer.mjs` moves it to an `env` import after the link, and every global index is kept. Interleaved on node, n=9, against the same `long64` binary: 1.034x blended for the import (A/A 1.000x) and 1.083x for the export. phasm's `long64.rc` builds the import form. A side module has been linked only against the exported global. The import form is verified for PHP itself and not yet for loading a side module (open).

### Extensions

`get_loaded_extensions()` is the oracle. `tests/integration/shims/loaded-extensions.spec.ts` asserts the platform map against it in both directions. The `/__php` route as the exposure point is not traced (open).

**27 extensions** on 2026-09-29: Core, PDO, Reflection, SPL, SimpleXML, Zend OPcache, cfwpark, ctype, date, dom, filter, hash, json, lexbor, libxml, mbstring, pcre, pib, random, session, standard, tokenizer, uri, vrzno, xml, yaml, zlib. mbstring is in the list from 2026-09-08. The list has no iconv, gd, curl or openssl. `src/site/shims/gd-surface.ts` supplies a tier-1 gd function surface for the image paths (see gd below).

`DEFAULT_PLATFORM` is split into `NATIVE_PLATFORM` and `POLYFILLED_PLATFORM` (`src/ops/composer/packagist.ts`). A requirement met only by a polyfill answers `unverifiable`. A native requirement answers `installable`.

Function-name evidence is misleading. opcache's `func_info` table names functions from extensions the build does not have.

#### The Nine Inherited Absences, Scored

phasm's `src/rc/control.rc` records that the zero-list was reconstructed from another binary's `CONFIGURE_COMMAND` string, so most entries carried no reason at all. Scored 2026-09-08 by counting unambiguous call sites across `drupal-src` (core, vendor and 65 contrib modules). `symfony/polyfill-*` is excluded, because a polyfill defines the symbol precisely when the extension may be absent, and counting it inverts the reading.

| extension   | call sites                                                            | verdict                                     |
| ----------- | --------------------------------------------------------------------- | ------------------------------------------- |
| `bcmath`    | 0                                                                     | refused                                     |
| `calendar`  | 0                                                                     | refused                                     |
| `exif`      | 0                                                                     | refused                                     |
| `phar`      | 0                                                                     | refused                                     |
| `intl`      | 0                                                                     | refused                                     |
| `tidy`      | 2, both `webform`, one a Drush command and one its docs generator     | refused                                     |
| `xmlreader` | 1 file, `migrate_plus`'s XML data parser                              | refused, recorded as a ceiling              |
| `zip`       | core's `Archiver\Zip` unguarded; 3 contrib all `class_exists`-guarded | refused                                     |
| `xmlwriter` | 2 contrib modules SUBCLASS it                                         | refused; the stand-in is the implementation |

`intl` reads zero against the unambiguous symbols. Core's `composer.json` names no `ext-intl` while it ships `polyfill-intl-grapheme`, `-idn` and `-normalizer`. The claim is bounded to the measured population. `drupal/commerce` requires `ext-intl` hard and is not in this tree.

The first run of the census (undated) counted 249 hits in 106 files. Those hits were Symfony's serializer `Normalizer` and a bare `Locale`, not `ext-intl` symbols. The unambiguous count is zero.

The composer channel agrees. Across those 65 modules the `ext-*` requirements are `ext-json` x4, `ext-xmlwriter` x2, and one each of `ext-soap`, `ext-simplexml`, `ext-relay`, `ext-redis` and `ext-dom`.

**A census defect in a polyfill.** `XMLWRITER_FIX` (`src/site/shims/xmlwriter-fix.ts`) supplies the methods `simple_sitemap` calls. `xmlsitemap`'s `XmlSitemapWriter` calls `openUri()` in its constructor and `writeRaw()` on every link. Both methods are implemented. `flush()` returns bytes for a uri writer and the document for a memory writer, as libxml does. Three cases in `tests/node/interp/xmlwriter-parity.spec.ts` compare against the real extension byte for byte. A stand-in is inventoried against every subclass in the tree, not only the one that prompted it.

#### gd, Refused on a Measurement

`drupal/core` requires `ext-gd` hard. The question is whether a correctness gap follows from not having it. It does not. `CfwImageToolkit::parseFile()` answers width, height and mime from `getimagesize()`, which lives in `ext/standard` rather than in gd. That is true of php-src and silent about any given wasm build, so it was measured on the shipping binary with `gd` confirmed absent in the same reading:

| file                          | reading                                     |
| ----------------------------- | ------------------------------------------- |
| the shipped druplicon PNG     | 88x100, `image/png`                         |
| a WebP from the delivery path | 80x91, `image/webp`, `IMAGETYPE_WEBP` 18    |
| a JPEG from the delivery path | 60x68, `image/jpeg`                         |
| a text file                   | `false`, which is what `isValid()` rests on |

Image fields store real dimensions, `max_resolution` validation runs, and a file that is not an image is refused. What gd would add is pixel work inside the 128 MiB isolate on the fill path. The front-worker encoder already produces WebP, which the isolate cannot. Zero of the 65 contrib modules requires `ext-gd`, and composer never runs on the edge.

The remaining ceiling: contrib code that calls `imagecreatefrom*` directly reaches the gd surface shim. `src/site/shims/gd-surface.ts` declares `GD_API`, 40 functions the WordPress, Joomla and Drupal image paths call, plus the constants `Shim\\Gd` defines. The surface is tier 1 by decision and covers part of ext-gd. `imagecolorat`, the drawing primitives and text stay undefined. The refusal behaviour for those is not traced (open).

### mbstring

The polyfill is scored against the real extension as an oracle by `bun run measure:mb-parity` (`scripts/measure/mb/parity.ts`). The scoring covers the whole codepoint space of **1,112,064 scalars** (`0x110000` minus 2,048 surrogates) with no sampling.

| measurement                              | before | after  |
| ---------------------------------------- | ------ | ------ |
| the corpus, 1,302 cases (2026-09-07 row) | 77     | 47     |
| Drupal core's exposure within it         | 33     | **10** |
| `mb_strtolower` over the full space      | 95     | 0      |
| `mb_convert_case` titlecase              | 273    | 0      |
| `mb_strwidth`                            | 9,733  | 0      |

A parity count is a property of the corpus on the day it ran. Read the figures from the instrument.

| measurement                   | superseded reading                        | why it is superseded                                                                                               |
| ----------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| corpus size, before and after | 1,232 cases, 37 failures, core exposure 0 | the parity instrument reads 1,302 cases, 47 failures, core exposure 10 on the same row; this line was a stale copy |
| `packagist.ts` corpus figure  | a third count                             | the parity instrument is the source; the figure is not carried here                                                |

The tables are generated from mbstring and live on the asset layer, at +1,034 bytes gzipped there against +4,690 inlined. They are generated through workerd, whose `toLowerCase` is byte-exact against native mbstring. node's ICU is 28 codepoints off. `tests/unit/drupal/unicode-workerd.spec.ts` runs the casing sweep inside workerd on every commit.

Sanitising harder does not close the remaining invalid-byte cases in `mb_str_split`, `mb_lcfirst`, `mb_trim` and `mb_str_pad`. It regresses 19 cases that pass today. Reproducing mbstring's error-marker model closes them (judgment; unmeasured).

**Ten are reachable from core, and they are one function.** `mb_convert_encoding($s, 'EUC-JP')` returns `false` for every input, including pure ASCII, where the extension returns bytes. GBK and Windows-1252 substitute differently. Core has three call sites. The polyfill also defines 22 fewer functions than the extension (`mb_strcut`, `mb_convert_kana`, `mb_parse_str`, the `mb_ereg_*` family). Calling one of those is a fatal error. No caller exists in core or vendor.

Faking the extension is worse than either. A stub module entry segfaults with exit 139. Both Symfony bootstraps branch on `extension_loaded('mbstring')`, and the stub makes `iconv_strrpos()` and `mb_strrpos()` recurse into each other.

The compile cost is measured from a matched pair in `vendor/` (since removed from the tree) that differs only in this extension: `static-o2` against `static-mbstring`, both 8.3.11 wasm32, 22 against 23 extensions, measured 2026-09-07. The difference is **+1,097,508 raw bytes**. Of that, **+646,396 bytes is data written into linear memory** across 3,601 additional active segments. `WebAssembly.compile` adds +0.9 ms locally.

| claim                                                                                    | superseded by                                                                                                                                                                                | date       |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| refused at +586,648 gz against ~222,000 bytes of headroom                                | matched-pair measurement, +1,097,508 raw bytes (above)                                                                                                                                       | 2026-09-07 |
| +8 ms edge startup on the first pass (18, 14, 10, 11 ms for identical bytes re-uploaded) | a content-hash compile cache made each re-upload after the first an under-read; each upload carries a unique wasm custom section, which forces a cold compile and does not change validation | 2026-09-08 |

The speed case is close to absent. The ASCII fast path already covers it. Three real renders make 101, 112 and 114 `mb_*` calls, of which `mb_check_encoding` is 55-65%. On that mix the shim costs about 120 us of a ~23 ms render, about 0.5%. It is faster than the extension on long ASCII `mb_strtolower`, because it calls `strtolower()`. `ext-mbstring` is listed in `NATIVE_PLATFORM` (`src/ops/composer/packagist.ts:93`), so contrib requirements for it do not degrade to `unverifiable`. What remains open is the ten core divergences and the 22 absent functions.

**Edge startup is measured, 2026-09-08: +2 ms, 0.2% of the 1,000 ms budget.** Each arm is imported as `CompiledWasm` and instantiated at module scope on a throwaway free worker, n=4 interleaved. `static-o2` reads 9 / 8 / 11 / 10 ms and `static-mbstring` reads 12 / 11 / 11 / 12 ms. Instantiation is the step that counts. A `CompiledWasm` import is compiled by the platform ahead of time, so importing alone would price the code section only. The growth here is 3,601 additional active segments in the data section. Every reading reported 1,536 memory pages and 95 imports, so the segment copy ran in each.

The build flags go through `CONFIGURE_FLAGS` as `--enable-mbstring --disable-mbregex`. `WITH_MBSTRING=static` emits `--with-mbstring`, which `ext/mbstring/config.m4` ignores. The cost to watch is the isolate: +0.62 MiB against 19.50 MiB of headroom, with the extension's runtime buffers unmeasured on top.

### The Clock

In-PHP `microtime()` returns a real epoch, but it does not advance between I/O. PHP's clock is the glue's `_emscripten_date_now = () => Date.now()`, and Workers freeze that. So an application timestamp is correct, and a duration taken from two readings is not. The host depends on the same fact. `nowMs()` is `Date.now()` and arms every alarm and every `expires_at` (the `nowMs()` body is not located in this pass; open).

`tests/integration/interpreter/clock.spec.ts` covers the clock. `/clock` was a probe route in `src/probes/min.ts` (removed 2026-12-26) and reported `absoluteS` and `jsAbsoluteMs`.

**The virtual clock is on by default** (`src/runtime/virtual-clock.ts`). The platform clock is unchanged. PHP's view of it is not. Inside one synchronous run the clock returns `max(platform, base + calls * kappa, last + 1 microsecond)`, capped at the platform clock plus 60,000 ms. `calls` counts the glue's host-call imports (SQL bridge, file system calls). `base` is the platform clock at the start of the run. Each run starts again from the platform clock.

`VIRTUAL_CLOCK` unset or `1` selects the virtual clock. `0` or `off` selects the platform clock. `frozen` holds PHP's clock still for a run, as the platform does. `simulated` is the virtual clock over a platform clock that is held still, which makes a local run repeatable. `VIRTUAL_CLOCK_KAPPA_MS` sets the milliseconds charged per host call. It defaults to 0.13, the median of nine warm Drupal renders on a local workerd (range 0.085 to 0.164), taken as elapsed time over counted calls.

The reason is every loop that waits for a deadline. Core's queue loop in `Cron::processQueue()` ends when `time()` passes its 15 second lease. On a frozen clock, a queue drains whatever its size. The Batch API's `Timer::read()` test against 1,000 ms never fires, which leaves only the pack's 20-operation cap to end a progressive request.

**Deployed readings, paid throwaway.** A probe route ran one synchronous loop of 1,000,000 iterations, each reading `microtime(true)`, `time()` and `hrtime(true)`. Measured 2026-11-23:

| `VIRTUAL_CLOCK`                                             | `microtime` delta | distinct values | `time` delta | `hrtime` delta | n            |
| ----------------------------------------------------------- | ----------------- | --------------- | ------------ | -------------- | ------------ |
| `0` (platform clock; the build of 2026-11-23 read it unset) | 0 s               | 0 changes       | 0 s          | 0 ns           | 6            |
| `1`, default kappa                                          | 1.953125 s        | 1,000,000       | 2 s          | 976,562,500 ns | 3, identical |

The first row is the platform premise: the clock does not advance across a synchronous `php._run()`. The flag adds about 0.22 microseconds of CPU per read (derived from warm object `cpuTime` of 2,141 ms against 1,481 ms over 3,000,000 reads).

| workload (n=1 each)                                                   | clock off                                                                | clock on                                                                               |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| core's queue loop, 1,200 items of 400 `file_exists` calls, 15 s lease | 1,200 processed, PHP time delta 0 s, `cpuTime` 18,644 ms, wall 21,507 ms | 281 processed, 919 left, PHP time delta 14.795 s, `cpuTime` 3,487 ms, wall about 4.0 s |
| progressive batch, 200 operations of 2,500 host calls                 | 20 operations per request, 10 requests                                   | 4 per request, 50 requests                                                             |

The queue drained 281 items against about 280 predicted locally. The per-call constant overstates the platform. The default 0.13 ms turned 3.49 s of CPU into 14.8 s of virtual time, about 4 times too much for this probe (derived from one queue run). The default was calibrated on a local workerd. The overstatement sets what a lease or a step budget means in wall terms. A deployed recalibration is owed (open).

Durations PHP computes in-process, such as `renderMs` and the `x-cfw-render-ms` header, are modelled from call counts. They are never a CPU measurement. Work that makes no host calls does not advance the clock. A worker that burns CPU in pure PHP between calls is therefore undercounted, and the frozen behaviour returns for it. A row written while the clock runs ahead carries the advanced time, by up to 60 seconds. An absolute CPU figure still comes only from `cpuTime`.

### The Interpreter Pin

The pin is artifact `15536064062` (`interp.lock.json`: `repo` `drupflare/phasm`, `variant` `long64`, `phpVersion` `8.5`). It names two files. `.interp/php8.5.wasm` is 14,046,743 bytes, `sha256` `c72ef9037aed349b532e21b858bc45f92e005f4820a4f89faa79cd9a3067a0c6`. `.interp/php8.5-worker.mjs` is 1,035,841 bytes, `sha256` `436a90df5d8230a5cb512f0590efc20669ac6edaa968478cca4d1fbbed6891d8`.

The 8 MiB C stack and its stack guard are measured on artifact `14793354647` (phasm `374de56`, CI run `45120212983`), dated 2026-11-23. That link has a wasm of 14,216,032 bytes, `sha256` `199fb90d...`, and a glue of `fa79e319...`. Its stack pointer starts at 12,805,488 and its stack end is 4,416,880, a span of exactly 8,388,608 bytes. The guard holds 13,031 checks. The current pin's stack size is not verified (open).

| claim                                                                                  | superseded by                                                                                                                                        | date       |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| pin artifact `12463245201`; wasm `e723ca7b...` at 14,011,458 bytes; glue `ec6a8901...` | artifact `14793354647` (wasm `199fb90d...` at 14,216,032 bytes; glue `fa79e319...`), itself superseded by the current pin `15536064062`              | 2026-11-23 |
| shared boot image of 91,095,040 bytes (1,390 pages)                                    | 67,108,864 bytes (1,024 pages, 25 chunks); the 1,006-page arithmetic (1,390 minus 384) matched the start, and the authenticated render grows past it | 2026-11-23 |

The 32 MiB stack is the phasm default. Its stack end was not read, so 32 MiB is not a measurement.

The shared boot image for the pack context is 67,108,864 bytes (1,024 pages, 25 chunks), measured 2026-11-23. The generation, driver and config hashes are unchanged, so the interpreter identity is the only changed input.

| render                                                   | linear memory after                          | isolate after |
| -------------------------------------------------------- | -------------------------------------------- | ------------- |
| anonymous `/`, fill                                      | 64.00 MiB (1,024 pages), no growth on 5 of 5 | not read      |
| authenticated `/`, first render after a provisioned boot | 69.56 MiB (1,113 pages)                      | 87.86 MiB     |

Measured on a plain boot, local, n=5 fresh objects per arm, 2026-11-23.

The start holds an anonymous render, and the boot image captures the start size. An authenticated render grows past it. An anonymous peak below 1,024 pages cannot be read, because the start clamps it. Lowering `INITIAL_MEMORY` buys nothing measurable until that peak is read below the start. `INITIAL_MEMORY` is unchanged.

The recycle sequence (delete the container row, render, drop, render) reads 71.81 MiB of linear memory and 90.11 MiB of isolate after the second boot, n=5, 2026-11-23. The recycle thresholds are 112 MiB and 124 MiB, so the second boot is 40.2 MiB and 33.9 MiB under them. The container row is back after the first render on 5 of 5 objects. The second boot does not set the rebuild flag. One full-file run failed the rebuild test with the second boot recycled. Another full-file run passed it, and so did a run of the test alone. The cause of the single failure is not established. Linear memory rules out the threshold.

A warm heap read inside a file after earlier tests reads larger than the same test run alone. `enable-memory.spec.ts` read 72.94 MiB inside its file and 64 MiB isolated (n=5). The cause is not established. Quote the isolated reading until it is.

Test floors on the current image: the warm-heap floor in `enable-memory.spec.ts` reads the start. The boot-image capture in `boot-image.spec.ts` reads at least the start (two bakes, 67,108,864 bytes each). The anonymous-render case in `linear-memory.spec.ts` asserts no growth. Two `linear-memory.spec.ts` cases still fail and are open. The spare-start comparison assumes an anonymous render grows the start. The authenticated headroom bound of 48 MiB was set against a 96 MiB start. The authenticated headroom measured on the current image is 58.44 MiB.

### Outside Effects on the Outbox

Mail, outbound HTTP, Redis and the cron firing run through folio's `Outbox` (`@gmitch215/folio/workers`, pinned `^1.3.1` in `package.json`). The wiring is `src/ops/outbox.ts`. There is one table per lane: `cfw_outbox_mail`, `cfw_outbox_http` and `cfw_outbox_cron`. A row is claimed and flushed (`storage.sync()`) before its effect runs. Its completion is flushed after. A successor that finds a running row with an expired lease knows the effect may have run.

The policy is set by kind in `OUTBOX_POLICIES` (`src/ops/outbox.ts`):

| lane | kind               | policy   | key use                                                                        |
| ---- | ------------------ | -------- | ------------------------------------------------------------------------------ |
| mail | `mail`             | `resend` | SMTP `Message-ID` `<key@sender-domain>`; `X-Cfw-Outbox-Key` on API and binding |
| http | `http`             | `resend` | `Idempotency-Key` on POST, PUT, PATCH and DELETE                               |
| http | `redis-idempotent` | `resend` | none; a read, `SET`, `SETEX`, `MSET`, `DEL`, `UNLINK`, `EXPIRE`, `PEXPIRE`     |
| http | `redis`            | `report` | none; every other command, never run twice                                     |
| cron | `cron-idempotent`  | `resend` | a firing that reaches SQL passes only                                          |
| cron | `cron`             | `report` | a firing that reaches a PHP unit; the cursor moves past that unit              |

The outbox owns these behaviours:

**Message-ID is SMTP only.** Cloudflare's header reference lists `Message-ID` as platform-controlled and answers `E_HEADER_NOT_ALLOWED` for it (read 2026-11-23). The API and the `send_email` binding carry the key in `X-Cfw-Outbox-Key` (`src/ops/mail/index.ts:565`). That header is traceable and not deduplicated. Over those two transports, a reset between the relay accepting a message and the completion flush can still deliver it twice. The outbox narrows that window and names the key. It does not close the window.

**The queue tables stay.** `cfw_mail_queue` and `cfw_http_queue` remain PHP's intake and its record. `deferredStatus()` reads the attempts from them, so every reader of them is unchanged. The drain copies a row into the outbox, and the outbox owns the send. A mail row is parked at `retry_at = MAIL_IN_OUTBOX` in the meantime. An http row is matched by key and queue time.

**The cron claim follows the stamp.** `cronLastRunMs` is written and awaited before discovery boots a kernel, and the claim row follows it. This order keeps the failure direction safe: a reset between the two skips an interval and never repeats a firing. It also keeps the stamp ahead of discovery, which can kill the isolate.

**HTTP retries use the wire status.** A 408, 429 or 5xx is asked again while the budget lasts. The budget is three attempts for an idempotent method and one otherwise (`attemptBudget`, `src/ops/deferred-post.ts:165`). A 4xx is cached and final.

**Retry rule 1.** `resetRecovery()` takes a `writes` flag, and `writesOnGet()` names `/cron/{key}`, `/admin/reports/status/run-cron` and `/wp-cron.php`. A reset GET to one of those is not retried unless it carries an attempt id. A GET never does.

A mail or http row writes an outbox insert, a claim update, a completion update and a delete beside the queue's own writes. It flushes three times. The rows meter moves by that much per outbound fetch.

A reported row stays in its table, and the newest 50 per lane are kept (`REPORTED_KEEP`). `/serve-stats` lists them under `outboxReported` (`src/do/stats.ts:286`), with the instruction to check the receiver before re-enqueueing. `reenqueueReported()` (`src/ops/outbox.ts:168`) re-enqueues a row under a new id. No owner route calls it.

Still open: Drupal queues stay at-least-once by design (rule 6). Stepped ops jobs (rule 7), the POST attempt-id holes (rule 8) and the retry timing (rule 9) are outside the outbox.

### The Site Database Snapshots

The manifest names `assets/drupal/site.sqlite` at `sha256` `85aa11dc0200a14f27ef33afabfc11cc2af6446e336b71d82b62ad39fb3e23e2`, 5,832,704 bytes, `md5` `e29f46b7b988c7a7d0d0f25f1932cec2` (`cdn-manifest.json`, lines 211-214).

Two snapshot keys hold earlier bytes of that file. `snapshots/site.sqlite.9457d4507a57` holds `sha256` `9457d4507a574f3fd4a68a2089587b3ef2bb75430cf2f848dc735e718d934933`, 5,832,704 bytes (line 349). `snapshots/site.sqlite.0f95160e9998` holds `sha256` `0f95160e999884e8feee083e457d397ad8360a3e5f3498136d77d40855e7c562`, 5,832,704 bytes (line 328). Commit `0b0fcdd81e` (2026-11-15) set the manifest entry to `9457d450...`. The bucket object then held `0f95160e...` at the same size, last uploaded 2026-11-08. A `bun install` restore would have failed its sha256 check against those bytes. The `backup:cdn --upload` run on 2026-11-23 archived that bucket object to `snapshots/site.sqlite.0f95160e9998` and uploaded the committed bytes.

The bucket objects behind these keys were not read in this pass (open).

A `backup:verify` run on 2026-11-23 read 63 keys over HTTPS, and all matched. That result is the record for that date.

The manifest carries `snapshots/php8.5-worker.mjs.*` keys for the mirror entries (lines 235 onward). The two long64 mirror entries were archived on 2026-11-23 to `snapshots/php8.5-worker.mjs.wasm.e723ca7bf0a2` and `snapshots/php8.5-worker.mjs.ec6a890146d4`. Which bytes the mirror entries name is not resolved in this pass (open).

Boot images are not backed-up keys. The manifest covers `vendor/` and `assets/drupal/site.sqlite`, so the boot-image rebake needs no upload.

## Real Workloads

`config/corpus.yml` pins 31 entries by commit, the `stock` pack row among them. The entries are government, university, non-profit, media and product distributions, plus module suites. `scripts/e2e/corpus/lane.ts` delivers each one the way a migration would: a native install, the database landed through `drangler migrate install`, the locked packages through `/install`, and the custom code through `drangler modify`. It scores 13 capabilities: install, container build, anonymous and authenticated render, entity CRUD, form submit, file read and write, queue and cron, outbound HTTP, update, cache rebuild, config import and module workflow. `docs/architecture/compatibility.md` is the rendered result, generated from `docs/compatibility.json`. The website fixtures page reads the same file.

### Current Status

| figure                                                                                                                                                                                        | method/instrument                                                                                              | environment                  | n and spread         | date                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------- | ---------------------------------- |
| 31 codebases: 2 deployed, 11 verified, 3 partial, 3 unsupported, 7 need an upgrade to Drupal 11, 5 pending                                                                                    | rollup of the per-row states in `docs/compatibility.json`, as rendered in `docs/architecture/compatibility.md` | local lane and deployed lane | one run per codebase | last-run column, latest 2026-12-17 |
| WordPress: 14 codebases, 1 verified, 0 partial, 0 unsupported, 13 pending                                                                                                                     | same rollup                                                                                                    | local lane                   | one run per codebase | last-run column, latest 2026-12-17 |
| Joomla: 13 codebases, 0 verified, 1 partial, 0 unsupported codebases, 12 pending (the partial one is the stock row, 6 of 10 applicable capabilities passing, with 3 capabilities unsupported) | same rollup                                                                                                    | local lane                   | one run per codebase | last-run column, latest 2026-12-17 |

The Deployed Runs table in `docs/compatibility.json` lists farmOS, Thunder and GovCMS at 13 of 13 on paid, `simple_oauth_21` at 13 of 13 on free, and `lagoon_cachebackend` at 12 of 13 on free. The rollup's status column counts 2 deployed.

WordPress 7.1.4 runs in a Durable Object with a `wpdb` seam over the object's SQLite (`docs/architecture/wordpress.md`). The one verified WordPress codebase is bedrock (`c64c80e6`). Its local run of 2026-12-17 reads `inline` or `parked` on every row except `container build` and `config import`, which read `-` because WordPress has no compiled container and no config sync. `docs/architecture/wordpress.md` states that the 14 repositories in `config/wp-corpus.yml` are all `pending` in the config. The other 13 have no run. No WordPress row is deployed. WordPress Multisite is refused by name.

Joomla 6.2.0 runs under `CMS=joomla`, which is off by default (`docs/architecture/joomla.md`). The stock row (`d7b2268f`) reads 6 of 10 capabilities on the local lane, dated 2026-12-17, and has no deployed run. The 13 entries in `config/joomla-corpus.yml` are `assessment: pending`. No Joomla memory reading exists, and a Joomla site has no boot image. Its page store refuses every response (`JOOMLA_SERVING` in `src/joomla/store-rule.ts`).

### Corpus Record of 2026-09-29

On 2026-09-29, 15 of the 27 codebases the corpus then held passed all 13 rows on a local runtime, and farmOS, GovCMS and Thunder passed all 13 on a deployed Worker. The 27 figure is the record's own count and predates the 31 entries `config/corpus.yml` holds.

### Product Defects Found by the Corpus

The corpus work found 104 defects: 46 in the product, 39 in the lane, its probes and tests, 16 in the native install harness and 3 upstream. The product defects that would have reached users, and the mechanism each one relies on, follow.

Above 2^27 bytes, `subarray` throws. Once linear memory passed 128 MiB, `TypedArray.prototype.subarray` failed for any begin offset from 134,217,728 up, and emscripten decodes every string longer than 16 bytes with it. About half the live drives failed with a 1101, depending on where a string landed. A local workerd does not enforce the limit. `safeHeapSubarray()` in the tuned glue builds the view with the constructor above the limit.

Host calls leaked a copy of their argument. vrzno's `vrzno_expose_callable()` passes an error string to `zend_is_callable_ex()` and never frees it: 256 bytes per call for a 56-byte argument, and about 185 KB per `/admin/modules` render. The glue asks only for the argument shapes that can be callable. The upstream `efree` is owed at the next interpreter build.

The installer honours composer `replace`. Open Y's sub-projects asked for `ymcatwincities/openy`, which the 11.x distribution replaces, and a depth-first walk fetched the Drupal 9 distro first. `installTree()` walks breadth first and remembers what a package replaces across calls.

A compiled container can outlive the code it describes. A migrated site enables its modules before their code arrives, and on farmOS the boot read a `cache_container` row naming services that did not exist yet. A delivery that changes wiring drops the container and discovery bins after it verifies.

Drupal Canvas's fiber loop needs a stand-in. Without one, varbase rendered no login form. `PhpWasmSyncFiber` carries the static handler that Canvas's loop is rewritten to use, and the render, cron and update fragments share one stand-in instead of declaring three.

`uniqid()` spins on a clock that does not move. PHP's `uniqid()` polls `gettimeofday()` until the microsecond changes. Inside a synchronous run the platform's clock does not advance, so the second call in one run spun to the CPU limit: 302,500 ms, 3.4 billion `Date.now()` reads, identified by disassembling `zif_uniqid`. The claim made two calls, one per lock backend. A local workerd advances the clock and finished in 10 s. The stand-in steps one microsecond past the last id instead of waiting. The claim answers in 14.9 s of CPU. No date is recorded for this measurement.

A boot after a drop reuses the dropped interpreter's memory. Before that, each reset after a drop on deployed farmOS found the old 93-113 MB heap alive, and a second heap was allocated beside it. See Memory.

The parked fetch encodes base64 with the chunked encoder the file store already had. The encoder it replaced built one character per byte, which cost 44 MB of heap per MB of body, twice per reply, and reset fresh isolates on farmOS's update check.

Interpreter retention hands a resident interpreter to the next instance. Every boot closure follows the new owner except the installed-module mount, which kept the booting instance's `sql`. A class first loaded after the handover failed, and Drupal's container then refused that service for the life of the interpreter. Fix status is not stated.

Installing the driver module and `drupflare` in two calls took farmOS's claim to 25.3 s of CPU against the 30 s paid default. One call takes 9.7 s.

The front worker retries a safe request once when the site's object is reset. It keys on `durableObjectReset`. A reset for memory arrives as `overloaded` plus `durableObjectReset` with no `retryable` (read off a deployed probe, n=8). A farmOS demo drive showed two GETs retried and answered 200. A POST is never repeated: a write made before the reset is committed, which a retried claim answering 409 showed. The hop to the primary after a lane refuses gets the same one retry. Without it, a primary resetting at that moment answered 500.

What a reset and its retry cost a visitor, on Paid, 2026-11-23. One stock claimed site, client wall from one laptop, n=8 per arm, median (range):

| figure                                                                              | method/instrument           | environment                  | n and spread                     | date       |
| ----------------------------------------------------------------------------------- | --------------------------- | ---------------------------- | -------------------------------- | ---------- |
| warm GET 821 ms (572 to 1,016)                                                      | client wall from one laptop | Paid, one stock claimed site | n=8                              | 2026-11-23 |
| cold first GET 3,216 ms (2,924 to 5,352) with the boot image                        | client wall from one laptop | Paid, one stock claimed site | n=8                              | 2026-11-23 |
| cold first GET 3,605 ms (2,599 to 4,311) plain                                      | client wall from one laptop | Paid, one stock claimed site | n=8                              | 2026-11-23 |
| GET retried after a mid-request reset 2,389 ms (1,997 to 3,118) with the boot image | client wall from one laptop | Paid, one stock claimed site | n=8 per arm, 16 retried in total | 2026-11-23 |
| GET retried after a mid-request reset 2,504 ms (2,273 to 2,674) plain               | client wall from one laptop | Paid, one stock claimed site | n=8 per arm, 16 retried in total | 2026-11-23 |

The reset was `ctx.abort()` after the request's first await, through a probe route in a test build. The hop saw `durableObjectReset` with no `retryable` and retried all 16, each answering 200 with `x-cfw-retried: reset`. Of the retried wall, about 720 ms is outside the object (as for a warm GET), the failed attempt 0.5 ms, the successor 1,524 ms of wall and 897 ms of CPU, and the gap plus the second hop about 140 ms. The successor kept the same isolate and interpreter in all 16, so this reset kind does not pay a cold boot. A storage or memory reset may, and is not measured here.

The 2026-09-29 memory work, measured on a stock site. Three paired deploys of the shipping config compared the tree before the work with the tree after it, both arms of each pair run together: failed requests 28 to 0, distinct memory-reset events 53 to 0, object exceptions 105 to 0. Every control run failed the live lane and every treatment run passed it.

A reset POST is repeated only when nothing landed. The front worker tags each serve POST to the primary with an attempt id, and the object records it before PHP runs. Writes commit in order and the output gate holds subrequests, so a missing record means nothing landed and the POST is repeated once. A found record means it may have saved, and the visitor gets the Try Again page. About one row per POST is the recorded cost; no method is recorded. This covers a POST that died queued behind other work, not one that died inside its own render.

Background PHP can reset a freshly booted isolate. The alarm refilled ten pages 3-5 s after a boot, the isolate passed its memory limit at about 7 s, and the Run cron POST queued behind the alarm got a 503. `FILL_SETTLE_MS` (60 s default, `fillSettleMs()` in `src/do/levers.ts`) holds the fill, cron and reconciliation off an interpreter younger than that and re-arms for the end of the hold. A visitor's own render is never held. A held step lets the firing reach the mail and HTTP drains, which run no PHP. Paired deployed arms, one demo drive each: a failed POST in 3 of 3 drives without the hold and 1 of 3 with it; fill pages rendered during the drives 77 against 9.

Thunder's claim is split into invocations for a migrated site. A claim in one invocation ran a cold boot (5.1 s), plugin discovery (6.2 s), a container compile and router rebuild, then saved the administrator (2.0 s, all of it the bcrypt hash). A CPU kill rolls back every write in the invocation, so a retry starts from nothing. Measured stage by stage on a deployed object, no stage passed about 7 s. The front worker sends a migrated site's claim as three invocations: a warm-up that fills the discovery caches, the module install, then the claim, which finds both done. On a fresh Thunder deploy they read 7.1, 10.0 and 3.3 s of CPU. Two invocations were not enough: the install alone took over 32.5 s cold. The SQL bridge moved 44 MB in and 7 MB out over the claim, which is not where the time went. A site still on a module set the pack baked skips both phases: redeployed, the phases took 6 and 1 ms and the claim 9.1 s of CPU in one invocation.

The installed-module mount sets each file's `installed_at` timestamp, so a file's ctime and mtime reflect the install and not the boot. The update module re-fetches any project whose `.info.yml` ctime is newer than its last fetch. Before the timestamp, a young isolate that rebuilt the project list marked every installed project pending, and Run cron drained release XML for all of them inside one request. Deployed farmOS passed 3 of 3 demo drives twice (234 requests, 0 failed, 0 retried). Installed Twig templates recompile on each young isolate for the same reason.

The lazy mount holds the whole 12.2 MB compressed pack in memory when `COLD_PACK` is off. A build that streamed the pack into the object's SQLite and read each file with one query on first open was deployed on Thunder against the resident blob: three deploys per arm, run in pairs at the same time, 3 demo drives each. With the store, 323 requests, 4 failed, 29 reset retries (19, 0 and 10 per deploy). With the blob resident, 332, 1 and 9 (4, 2, 3). The spread inside one arm is larger than the difference, which is placement, and every failure was a POST repeat correctly refused. The store cost about 12 MB of storage per object for no measured headroom. Thunder's heavy admin pages take 90-110 MB of linear memory on a fresh isolate. After the lane's config import, linear memory alone read 134.8 MB, and a boot after a drop reuses that memory at its full size. Thunder's admin pages can still reset a fresh isolate, and its lane read 11 of 13 on one deploy. A GET that meets the reset is retried once. Most of that heap is compiled PHP: a warm stock admin heap holds 2,520 files and 40.7 MiB of opcodes.

`COLD_PACK` is on by default, except for WordPress on the free plan. `coldPackEnabled()` in `src/ops/cold/pack.ts` serves the pack from the object's own storage unless `COLD_PACK=0`. WordPress on the free plan stays off, because every WordPress request mounts a fresh interpreter and a staged pack adds 147 to 281 row reads to each one. The ladder inside a booted Thunder object puts the resident pack at about 14 to 21 MiB of a flush's budget (n=3, Paid). The reset rate with it on is not measured. Per object (local row meters, one pass; Paid prices from list rates): 403 rows written to stage and 13,148,160 bytes stored, 7 rows read at a cold boot, 387 for a cold page with 8 chunks cached and 157 with 64, and 0 to 1 for a warm page. That is 0.4% of the Free day's rows written once, 0.26% of Free storage per object, $0.0004 to stage and $0.0026 per month on Paid. A cold page took 256 ms against 230 ms resident (one pass, inside the spread). A new pack deletes the previous pack's rows once it is staged. The pack stays inert until the worker depends on a cartridge that reads `SQL_PACK_SOURCE`, and 0.3.1 does not.

`REFRESH_INSTANCE`, `RELEASE_EVICTED` and `REUSE_MOUNT` are removed. No file in `src/`, `scripts/` or `config/` names them. `RELEASE_HOST_GRAPH` is on by default, and `RELEASE_HOST_GRAPH=0` turns it off (`src/ops/release-host.ts`). A deployed probe read the dropped interpreter's root and large file buffers collected within one nudge of 28 MiB or less with it on, and never collected without it. It moves memory freed, not the reset rate: a local reset-rate arm read 6 of 6 resets with it on, n=3 per route, and showed no reset benefit. The objective, a lower flush-time memory peak, is open. Only the mechanisms in the superseded table below are closed.

A cold Thunder isolate completes its heavy pages. Thunder on Paid with this tree's fixes, counted only on rounds where the isolate id changed across a redeploy: 22 of 56 attempts were cold, and the rest were warm or failed on the network and were not counted. `/admin/content` completed 6 of 6, median 2.9 s wall (2.7 to 3.4). One cache bin cleared, 6 of 6. The full cache rebuild (the 11-step `/updb` chain) completed 10 of 10, and the admin render after it, with every cache empty, answered 200 on 10 of 10 at a median of 3.4 s (1.6 to 5.4). One of those ten met a memory-limit reset that the entry retry absorbed. The worker's own isolate total reads 82 to 86 MiB on cold admin renders and 112 to 117 MiB warm. The platform meter's reading of 200 to 269 MiB on cold admin renders was not taken in this run, so the 203 MiB line is untested.

Drupal derived the session cookie's `Domain` from the render host, which is the pinned origin, so a browser on an alias refused the cookie. The front worker rewrites links, `Location` and the cookie `Domain` for a KV-mapped alias.

Delivered packages are registered with `Composer\InstalledVersions`. Before that, `/admin/modules` answered 500 on Open Y the first time a module asked for drush's version.

`ParkSession` saves and restarts a started session around the yield. A request that parked an outbound fetch resumed with the session closed, so the Run cron success message never reached the next page.

A Views data row larger than Durable Object SQLite accepts makes the driver evict the cid, which is what a cache miss already means. Before that, the write threw and failed the render.

Smaller defects from the same work: the claim wrote config before `common.inc` loaded; `public://` itself was not a directory; the installer and drangler dropped `.json` files; the update chain did not load module files; `runJson()` took the first `{` in output a notice had prefixed; composer plugins were fetched as runtime packages; drangler measured upload batches in UTF-16 units.

### Superseded Results

| believed                                                                                            | replaced by                                                                                         | mechanism accepted                                                                                                                                                                                                                                                                                                                                                                                | date         |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| A held reconcile step held the mail and HTTP drains too                                             | a held step ended the firing, so a reset mail on a young isolate left 62.8 s after it was queued    | a held step lets the firing reach the drains, which run no PHP                                                                                                                                                                                                                                                                                                                                    | not recorded |
| The claim splits into three invocations for every site                                              | stock claim 5.5-8.4 s of CPU as one invocation, about 25 s as three (three paired stock deploys)    | only a migrated site splits; a baked module set skips both phases                                                                                                                                                                                                                                                                                                                                 | not recorded |
| A reset GET is retried only with the platform's `retryable` flag                                    | a reset arrives as `overloaded` plus `durableObjectReset` with no `retryable` (n=8, deployed probe) | the hop keys on `durableObjectReset`                                                                                                                                                                                                                                                                                                                                                              | not recorded |
| A reset POST is always refused                                                                      | a missing attempt record means nothing landed, so the POST repeats once                             | attempt-id record written before PHP runs                                                                                                                                                                                                                                                                                                                                                         | not recorded |
| Installed module files carried the isolate's boot time                                              | 1 of 3 demo drives before the change                                                                | files carry `installed_at`; 3 of 3 passed twice (234 requests, 0 failed, 0 retried)                                                                                                                                                                                                                                                                                                               | not recorded |
| Streaming the pack into object storage reduces memory                                               | store arm 323 requests, 4 failed, 29 reset retries; resident blob 332, 1 failed, 9 retries          | the resident blob stays; the store had no measured headroom                                                                                                                                                                                                                                                                                                                                       | not recorded |
| The `COLD_PACK` default is not plan-aware                                                           | `coldPackEnabled()` excludes WordPress on the free plan                                             | staged except WordPress on free                                                                                                                                                                                                                                                                                                                                                                   | not recorded |
| The state inventory gave the two pack tables no verdict, so a replica restore copied 13 MB of blobs | both tables are local                                                                               | a new pack deletes the previous pack's rows once staged                                                                                                                                                                                                                                                                                                                                           | not recorded |
| `REFRESH_INSTANCE` lowers the reset rate                                                            | 0 of 18 against 17 of 18 on the first comparison; repeat 2 of 24 against 3 of 24; did not replicate | flag removed; it also restarted dropped interpreters with a mismatched heap (13 `boot-image` failures, `rekey failed`, `memory access out of bounds`) and grew the heap to 231.5 MiB after an install against 98.1 MiB with it off; five specs failed with it on (`enable-memory` 98.7 MiB against 85.8; four in `interpreter-recycle`, peaks of 224.9 and 230.0 MiB against a 134.2 MiB ceiling) | not recorded |
| `REUSE_MOUNT` reaches a flush drop                                                                  | needed `REFRESH_INSTANCE`; never shown to reach a flush drop                                        | flag removed                                                                                                                                                                                                                                                                                                                                                                                      | not recorded |
| `RELEASE_EVICTED` frees evicted buffers                                                             | 5 of 6 resets against 6 of 6 on one reading; no run measured an evicted buffer                      | flag removed                                                                                                                                                                                                                                                                                                                                                                                      | not recorded |
| `/admin/content` takes 9 to 12 s cold on Thunder                                                    | 2.9 s median (2.7 to 3.4), 6 of 6, on Paid                                                          | the cold-isolate fixes above                                                                                                                                                                                                                                                                                                                                                                      | not recorded |

### Certification

A fixture is Certified on a plan after three passing runs in a row on that plan (`REQUIRED_STREAK` = 3, `certificationState()` in `scripts/e2e/certification.ts`). A row passes when its state is `inline`, `parked` or `degraded`. A `degraded` install still passes, and the note on that row says what was not stock. The runs of every commit form one sequence: a new commit neither resets the streak nor drops Certified, and the status names the newest passing run's commit in `last_certified_by`.

Once earned, a fixture holds Certified while at least three of its newest four runs passed every row and the newest run passed (`KEEP_PASSES` 3 of `KEEP_WINDOW` 4, `holds()`). One failed run therefore shows Deployed until the next pass brings the window back. A row that fails twice in the window does not hold, because a defect repeats on its row and a blip does not. No time-based lapse applies. The `expires` field holds the date of the latest passing run, and its comment says it is no longer a lapse date. A run made with a worker variable changed on purpose is an experiment and never counts.

A deploy that fails still writes a record, with every row unknown, because a failed run is the evidence that demotes a fixture. Only a run whose account had no budget left writes none (exit 3). The plan reported is the cheapest on which the fixture is Certified, free before paid. A pass on one plan is no evidence on another.

| believed                                                                                                                   | replaced by                                                                                               | mechanism accepted                            | date         |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------ |
| Three passing runs at the pinned commit earn Certified                                                                     | the runs of every commit form one sequence; a new commit neither resets the streak nor drops Certified    | `stateOn()` in `scripts/e2e/certification.ts` | not recorded |
| A badge lapses when no run has passed for twice the window (14 days at the default), and the three passes are earned again | no lapse; `expires` holds the date of the latest passing run; Certified is judged on the newest four runs | `holds()` in `scripts/e2e/certification.ts`   | not recorded |

#### Schedule and Rotation

`.github/workflows/certify.yml` runs daily at 03:23 UTC (`23 3 * * *`) and on manual dispatch. It leaves the pack suites workflow alone. Each day `scripts/e2e/rotation.ts` picks the fixtures to run from the pool, within a row budget of `rowsPerDay` (100000 in `config/corpus-certify.yml`) times one minus `reserve` (0.3), and within a rotation window of `CERTIFY_WINDOW_DAYS` (7 in the workflow). A fixture Certified at its upstream HEAD is left out. Demoted fixtures run first, then fixtures not yet certified, then Certified fixtures with a newer commit. Within a tier, a fixture that failed its last run once goes first so it is retried the next day, then one never run, then the one run longest ago, then the newest push. Ordering the third tier by push alone let the two most often pushed upstreams take both daily slots and left the others uncertified for weeks. A run is priced at the median rows of its fixture's runs in the last 14 days when there are two or more, and at the model otherwise; a fixture in `paidFixtures` does not count against the free row budget. A fixture that failed twice in a row is a defect and not a blip, so it goes back to rotating by its last run and cannot hold a slot every day.

The pool is six fixtures: farmOS, Thunder, GovCMS, LocalGov Microsites, Simple OAuth 21 and Lagoon Cache Backend. They are the fixtures that earned Certified in a local pass on 2026-11-24, and a fixture joins the pool once a local pass certifies it. The first status and history were published from that pass on 2026-11-24. The status and history are published at `cdn.drupflare.com/certified/`. The job reads `history.json` from there, writes `history.json` and `status.json` to the `certified/` prefix of the `drupflare-cdn` R2 bucket, and folds its own records into the history.

#### Free Plan First, Then Paid

Each fixture runs on the free account first. When that run fails on a limit the paid plan raises (a subrequest limit, a CPU limit, or the daily row quota that turns a site read-only), the run exits 4 after writing its record, marked with the limit it hit in `limited`. The same job then runs the fixture on the paid account with the CPU ceiling at 300,000 ms (`--cpu-ms=300000` in `.github/workflows/certify.yml`). A free pass skips paid. A memory kill does not trigger the fallback, because the isolate has the same memory on both plans. A fixture listed under `paidFixtures` goes straight to paid. That list is empty in `config/corpus-certify.yml`. Both records reach the history, so the status reports Certified on paid when the free runs keep hitting a limit and the paid runs pass three in a row, and free before paid when free passes. `--paid=false` (the `CERTIFY_PAID` variable or the dispatch input) turns the fallback off. The default is on.

A record carries the pinned commit of the fixture, the worker build as `HEAD` plus a digest of the working-tree diff at clone time (`5de5c5c00e+<12 hex>`), the plan, the CPU ceiling read back from the deployed script (300,000 ms on every paid run), the rows written by the site's own meter, and a `skipped` field with the composer patches that did not apply, the advisory blocking turned off, the constraints relaxed and the packages resolved off the project's own lock. The caveat for the streaks below, recorded for the runs of 2026-11-23: each run deployed a copy-on-write clone of a working tree that was not committed, and the tree changed between runs, so three passes are three different builds. They share a release label and no commit.

The table below is the run record, read on 2026-11-23 from the run records. Each row is a single deployed run per entry on the paid account unless marked. Runs made after the read are not included.

| fixture, pin                      | runs                                                                 | rows passing       | what the failing rows say                                                                                                                                                                                                                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| farmos, `414a6713`                | r5, r6, r7, builds `+1dae347ae252`, `+cf0f9576eea8`, `+5fe03e67926a` | 13 of 13 each      | none. Status as read: Certified on paid, streak 3, `expires` 2026-12-07 (a lapse date under the rule this record used; the current code applies no lapse). Install reads `degraded` (7 composer patches not applied; blocking off for SA-CORE-2026-017 and SA-CORE-2026-018). r1 to r4 failed in the native install before any deploy |
| thunder, `50686db3`               | r2, r3, r4, r5, r6                                                   | 13, 11, 11, 13, 11 | `update` and `cache rebuild` fail in r3, r4 and r6. r3 shows two isolate memory resets and four storage resets and no headers; r4's one 5xx carried `x-cfw-growth-refused`; r6's one 5xx carried the object-reset page and no governor header. Streak 0 after r6                                                                      |
| govcms, `b68803ff`                | r1, r2                                                               | 12, 13             | r1's `cache rebuild` answered 503 with 13 isolate memory resets on a build that predates the default-on governor; r2 passed                                                                                                                                                                                                           |
| varbase, `4431d589`               | r1, r2                                                               | 2 and 2            | every render after the container build answers 503 or "site restarted"; r2 recorded 15 5xx answers, 1 with the growth-refused header, 13 with the object-reset page and 1 with neither                                                                                                                                                |
| simple_oauth_21, `f2b73148`, free | three runs, 18:02, 18:07 and 18:11 UTC                               | 13 of 13 each      | none. Certified on free, streak 3. Rows written per run 20,420, 20,434 and 9,432                                                                                                                                                                                                                                                      |
| mantle2, paid                     | one run after tier 1                                                 | 13 of 13           | the `/enable` that ended at 31.5 s of CPU as one invocation completes in two (see Stepped Operations)                                                                                                                                                                                                                                 |
| lagoon_cachebackend, free         | one run                                                              | 12 of 13           | `queue cron` hit an isolate memory reset; a second run is owed                                                                                                                                                                                                                                                                        |
| activity_finder, paid             | three attempts                                                       | 0 of 13            | the claim over its migrated 312-module database cannot stay inside the 128 MB isolate: 21 resets on `/firstrun`, 5 `exceededMemory` invocations. Deferred                                                                                                                                                                             |

strawberryfield is parked. Its pin moved to the `v2.1.0` tag (`340a02c0`), which fixes the DataType and proxy return-type fatals. A rig run (n=1, no Cloudflare rows) then refused to enable on the module's own data: five `search_api_solr.solr_field_type.dense_vector_field_*` files whose ids lack the `_9_0_0` their file names carry, which core refuses on stock Drupal too. Drupal 7 fixtures are covered under Anachron.

### WordPress Measurements

The WordPress uncached front page costs about 1.0 to 2.0 s of object CPU, measured with Workers Observability `cpuTime` on a student free account on 2026-11-18. Its wall time is 1,125 to 2,250 ms, measured with `x-worker-ms` in the same runs.

| figure                                                                                                  | value                                                                                                                                                             | instrument                                  | environment           | n and spread                                             | date                     |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | --------------------- | -------------------------------------------------------- | ------------------------ |
| WordPress uncached front page, object CPU                                                               | about 1.0 to 2.0 s; two runs (n=10 and n=5) differ 2x, cause unknown                                                                                              | Workers Observability `cpuTime`             | Student free account  | n=10 and n=5 (two runs)                                  | 2026-11-18               |
| WordPress uncached front page, wall                                                                     | 1,125 to 2,250 ms; run one p50 2,250 (1,830-3,061, n=10)                                                                                                          | `x-worker-ms`, same runs                    | Student free account  | n=10 (run one)                                           | 2026-11-18 (same runs)   |
| WordPress fill, five routes                                                                             | median 2,324 ms wall, 1,956 to 3,481 (n=1 per route); 2.0 to 3.5 s                                                                                                | `x-worker-ms`                               | Paid throwaway        | n=1 per route                                            | 2026-11-23               |
| WordPress route `cpuTime`, twelve routes                                                                | 1,083 to 3,106 ms p50                                                                                                                                             | Workers Observability; see the route census | Paid                  | n=3 per route                                            | 2026-11-23               |
| WordPress cached hit                                                                                    | 0 ms object CPU, wall median 4 ms (n=9, student free); p50 3 to 78 ms by route (n=10, paid)                                                                       | Observability and `x-worker-ms`             | Student free and paid | n=9 (student free); n=10 (paid)                          | Not stated               |
| WordPress route-peak memory                                                                             | 64.0 MiB linear (cron 64.7), meter p50 109.9 to 134.8 MiB, highest 149.8 against the 203 line (34 drives)                                                         | Route census                                | Paid                  | 34 drives                                                | 2026-11-23               |
| WordPress translator                                                                                    | 2,372 of 2,372 statements replay against pinned MySQL; 0 unexplained differences over 1,849                                                                       | Local replay and differential               | Local                 | 2,372 statements; 1,849 in the differential              | Not stated               |
| WordPress page cache soak                                                                               | two 4,400-operation soaks, no stale content; one stale `/feed/` unexplained                                                                                       | Local `wrangler dev`                        | Local                 | Two soaks of 4,400 operations                            | 2026-11-22               |
| WordPress publish until fresh                                                                           | local 3.7 to 5.6 s (median 4.5, n=10); deployed 13.9 to 21.1 s on 2026-11-23 and median 12.1 s on 2026-11-30 against an 8 s project bound, so deployed is not met | Local and paid                              | Local and paid        | Local n=10; deployed n=3 (2026-11-23), n=18 (2026-11-30) | 2026-11-22 to 2026-11-30 |
| WordPress regeneration ceiling, free                                                                    | 45,138 renders/day, duration-bound at 2.25 s a fill; rows allow 89,104; weights assumed                                                                           | `free-envelope.ts` model, `derived`         | Model, free           | Not stated (2.25 s a fill)                               | Not stated               |
| WordPress cold boot, share of requests meeting one, wasm penalty against native, VPS comparison, joules | Not yet read                                                                                                                                                      | No instrument has been run on WordPress     | None                  | None                                                     | Not applicable           |

The WordPress rows are not comparable to the Drupal rows in `### Headline Figures Table` unless the instrument and plan match. The Drupal render rows are `cpuTime` on a deployed paid worker with both bins emptied, while the WordPress render rows are one-run readings on a student free account and a paid throwaway. A WordPress interpreter is dropped after every render, so there is no warm render to set beside Drupal's 38 to 60 ms.

The WordPress page cache is on by default in code. `pageCacheOn()` answers true unless `WORDPRESS_PAGE_CACHE` is `0` (`src/wordpress/store-rule.ts:23`). The deployed write-to-fresh bound is the open item.

### Anachron

Anachron is the layer that runs legacy module code on a current core.

#### Return Types

A module written before core typed a method fatals on load when it extends a core class: `ItemList::offsetExists($offset): bool` against a child with no return type. A tokenizer pass adds the return type core declares to each overriding method. The table of types is verified against the installed core by reflection: 85 typed methods under `core/lib/Drupal`, 28 of them `__toString`, which PHP adds itself. The table lists each class's exact type, such as `getIterator(): \ArrayIterator` for `ItemList` and `Map`, where `\Traversable` would still be a fatal. The pass narrows a declared type that is wider than core's, such as a `normalize()` returning `ArrayObject|array|string|int|float|bool|null` where core declares `array`, only when every return in the method is provably core's type. It refuses by name a bare `return`, a literal of another type, a body that can end without returning and a different parameter count. `static` and already-typed methods are skipped. The rewrite fixes the five strawberryfield DataType classes that fatal on load on php 8.5.7 against Drupal 11.4.11. Loading all 107 classes of that module one per process (local source, n=107) gave 86 ok and 21 failing without the pass, and 91 and 16 with it. The remaining 16 are missing Drush and Search API packages, plus a generated proxy the rewriter refuses by name. The PHP class has 93 rewriter tests. With `rewrite()` returning its input, 87 of them fail (control run).

The rewrite also runs where module files are stored, in `changeModuleFiles()`, through a TypeScript port (`src/ops/return-types.ts`). The PHP rewriter cannot run inside a synchronous transaction, and `/install` boots no interpreter. The pass is on unless `ANACHRON_RETURN_TYPES` is `off` (`returnTypesOff()`). The port is byte-equal to the PHP class on 43 recorded cases and on 8,056 files of mutated core, vendor and module code (53 MB), with 0 differences. Local wall time on node, median of 7 against median of 5: 32 ms against 459 ms for the module's 110 files, and 212 ms against 4,252 ms for 990 files. The `/install` receipt, a `/modify` commit and a `/git` pull carry `returnTypes` (`files`, `methods`, `refused` and the first 25 refusals). The integrity record holds the digest of the stored bytes. A second identical commit writes no row.

#### Drupal 7 Install Path

The Drupal 7 fixtures cannot be migrated, because the worker lands a Drupal 11 SQLite database. The lane builds the distribution natively, as its own packaging does: `drush make`, then `drush site-install`, in a PHP 7.4.33 and Drush 8.4.12 container with MariaDB. The SQLite driver cannot install Panopoly's serial column in a composite key, so the native build cannot run on it. The lane converts the tree's `.info` files to `.info.yml` and delivers the enabled modules through anachron. The native control is Panopoly 7.82, 97 modules, and its front page and four admin pages answered 200 (n=1).

Through anachron, the delivery carries 75 modules. The 21 Drupal 7 core modules and the modules whose names collide with Drupal 11 core (`views`, `media`, `link`) are left out. The record reads Panopoly 0 of 13 rows: the site answers 500 after the enables (n=1 per round, local `wrangler dev`). The gaps behind that 500, found by bisecting it one at a time, are fixed: an include-time `drupal_get_path()` and `module_load_include()` that run before the container exists, a `hook_info` answer Drupal 11 cannot index, a CSS file added three times that turns every option into a list, a missing `entity_get_info()`, `field_info_instances()` and `drupal_get_schema_unprocessed()`, and the `{system}` table. Of 30 uses in the scanned modules, 25 write a weight to `{system}`. A real table is kept from the discovered extensions, and a weight write is applied to `core.extension`.

Open: `hook_menu_local_tasks_alter` arrives with Drupal 11's arguments (a route name and a cacheability object) where Drupal 7 passed a router item, so `apps.module:216` throws and `/` answers 500 once `apps` is enabled. `defaultconfig` declares a serial `oid` in a composite primary key, which SQLite refuses on Drupal 7's driver and on the worker. Two cells that read `inline` (container build, module workflow) are scored by the first render, not by the enable step. The 13 rows are not rerun after the last fixes, since each would read the same 500.

#### Legacy Cache Tags

Output built from legacy cache and database calls is tagged, so core's page cache and the host's purge by tag keep working. A request-scoped collector takes tags from the cache API, variables, entity loads and database reads. A subscriber at response priority 200 adds them to any cacheable response. A write invalidates the tag it touches and `legacy:all`. The policy fails closed: a query whose tables cannot be parsed gets `legacy:all`, a read of a core-owned table that maps to no entity gets max-age 0, and `user_access()` adds `user.permissions`. Nothing makes a response cacheable that core did not. It is built and tested (14 query-shape cases and 11 kernel cases, 3 of them failing with invalidation removed). It is not measured: no hit rate or fills per write exist, since no fixture renders.

#### Claims Contract

The claims contract states three columns. The source text names it `docs/retrofit/claims.md`, a path that is absent from this repository. What runs is limited to behaviors a test or a measured run showed. What a module inherits is the PHP 8.5 engine, core's security fixes on code paths that go through core, platform isolation, the host's deny-by-default guards, and the rule that an access callback anachron cannot translate is a deny. What it does not inherit or fix is the module's own logic and vulnerabilities, contrib advisories after Drupal 7 ended (5 January 2025, `drupal.org/about/drupal-7`, read 2026-11-23), bundled third-party libraries, and performance, for which no figure is claimed.

Over the 75 delivered Panopoly modules, PHPCompatibility with `testVersion 8.5-` reported 234 findings in 1,943 files: 0 removed functions or syntax, 134 changed semantics (all one sniff, `trim()` with no character list) and 100 deprecations. PHPCompatibility cannot see string-to-number comparison, `null` passed to an internal parameter, or array access on `null`. Those are unmeasured, not zero. A token scan of the same tree counted 15 query strings built by concatenation or interpolation, 18 `eval`, 95 `unserialize`, 4 `extract`, 2 shell commands and 388 direct reads of request input. These are counts for review.

#### Open Gaps

Two fixtures are open. _webcms:_ a tar dist installs, core 11.4.12's removal of the `action` module is handled in the corpus project, a module kept outside a `custom` directory is picked up, and Group 1.x's `MemoryCache` constructor is met. After those, every enable on the rig answers `no JSON in output` (531 of 577), and the run hit its 3,600 s timeout. The cause is not read. The lane truncates the render error at 300 characters, so a circular reference path that ends in `cache_tags.invalidator` cannot be read from a result, and a missing `group_role` entity type is not investigated. _Panopoly:_ fixes (a field storage copied per entity type, `db_merge()` with `key(array)`, the theme registry and 14 schema functions, declared entity types that list and load) took a rerun to 56 of 71 and left 15 refusals. The first errors named for them are `menu_link_save()`, `filter_format_save()`, a Drupal 7 `role_permission` table and `drupal_parse_info_file()` at boot from `panopoly_core_apps_servers_info()`. An `entity_create()` on a declared type loads, but saving is not covered, and the next error there is `Class "SearchApiIndex" not found`. The `apps.module` hook-argument gap and the `defaultconfig` serial key above were not rechecked by that run. Both fixtures are open.

## Defect Classes

Each class below has a guard that fails on the shape rather than on one instance. The report does not count the share of defects these classes cover, so the claim that they account for most defects is unmeasured.

The internal bug ledger, read 2026-11-24 at 547 lines, records 137 bugs fixed, 88 of them with a test that fails without the fix, and 112 reported and still open. The ledger is internal tracking and is not in the repository.

| Class                                                            | Symptom                                                                                                                                                                                                                                                                                                                                                                         | Mechanism                                                                                                                                                                                                                                                                                                                                               | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | How it is caught                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built, tested, read by nobody                                    | A module is green on every commit and absent from every deployed site. Its unit test imports it and nothing under `src/` does.                                                                                                                                                                                                                                                  | The scan classifies modules, not functions. Probes are unreachable by design, so the scan separates them rather than counting them as problems.                                                                                                                                                                                                         | `bun run check:reachability` classifies every module as `edge`, `probe`, `script` or `dead`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `tests/node/reachability.spec.ts` fails on a new dead module and on a stale exemption.                                                                                                                                                                                                                                      |
| Load-bearing function not on the edge                            | The module is on the edge, but an exported function that starts a run has no caller. `/updb` advanced a run that nothing could create, and an operator saw `{"beat":"none","reason":"no-run"}`, which reads as nothing to do.                                                                                                                                                   | A module-level scan passes when the module is imported. The scan reports `unusedExports` and nothing asserts on it. `degradeHeaders()` had the same shape: with no caller, the `reduced` band never appeared on an answered response.                                                                                                                   | `src/do/reconcile.ts` imports `updbPrepare`, `updbRollback`, `updbAbandon` and `updbDrain` and dispatches the first three at lines 332 to 336. `degradeHeaders()` is called from `src/do/fetch.ts:178`.                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `MUST_BE_CALLED` in `tests/node/reachability.spec.ts` names the exports whose absence from `src/` means a capability does not exist. It is deliberately not a blanket rule: 785 entries are the legitimate exported-for-its-unit-test pattern, and a check that fails on all of them gets switched off.                     |
| Two mechanisms behind one header value                           | `x-cfw-cache: KV` is set both by `AGED`, the object answering a page stale by time from its own SQLite, and by `STALE`, the front worker answering a previous generation from `PAGE_KV`.                                                                                                                                                                                        | Both tiers set the same `x-cfw-cache` value. A run that reads `x-cfw-cache` measures one mechanism and files the number under the other. Reading `x-cfw-plan` to decide whether the compiled-plan tier answered is the same error.                                                                                                                      | Assert on the header that names the mechanism. `x-cfw-edge` separates the two (`src/site/edge/read.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The serve-edge spec requires `x-cfw-edge: STALE` plus `x-cfw-stale-behind`.                                                                                                                                                                                                                                                 |
| Binding absent from every lane                                   | The KV page tier and the stale-generation serve are unreachable when the binding is missing from the gate and from the shipping config.                                                                                                                                                                                                                                         | `pageKvEnabled()` returns false when `env.PAGE_KV` is undefined, and `readStalePage()` returns null on its first line. `reportToFleet()` returns early on an undefined `FLEET_DB` with the same shape.                                                                                                                                                  | Both bindings are declared in `wrangler.jsonc`. The tier is paid-only: `pageKvEnabled()` ends in `isPaid(env)`, so a free site stores nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A spec names the plan it asserts, and its control shows the free plan storing nothing.                                                                                                                                                                                                                                      |
| Catch that names an error raised outside its try                 | A wrong password in `runRedis()` escapes as a retryable transport fault, although the catch maps `ProtocolError` and `AuthError` to 502.                                                                                                                                                                                                                                        | `AuthError` is raised by `_connectOverSocket()`, which sits one line above the `try`, so the branch cannot match. The catch is correct and looks one call too late.                                                                                                                                                                                     | The handshake sits inside the `try` (`src/ops/tcp.ts:317`), and the catch at `src/ops/tcp.ts:337` handles both errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Reached only by a socket that connects and then refuses the handshake, so the mock has a reply for that case.                                                                                                                                                                                                               |
| Invariant enforced on one path, asserted on another              | A guard on one serving lane is missing from the other lane.                                                                                                                                                                                                                                                                                                                     | Two serving lanes exist. Any duplicated read path needs its guards asserted against the same fixture.                                                                                                                                                                                                                                                   | A spec varies the thing that distinguishes the paths: a cookie, an `Accept` header or a method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Every such case needs the anonymous control too, or a lane that answers nothing at all passes.                                                                                                                                                                                                                              |
| Guard that cannot fire                                           | A comparison against a value the reader never produces, transposed arguments, or a probe that re-resolves the state it checks survival across.                                                                                                                                                                                                                                  | The guard cannot fail on any input.                                                                                                                                                                                                                                                                                                                     | Remove the fix and require the test to go red.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A regression test that has never been seen to fail is not known to test anything.                                                                                                                                                                                                                                           |
| Decorative configuration                                         | Code reads as configuration and does nothing.                                                                                                                                                                                                                                                                                                                                   | `Request::create()` never reads `$_SERVER`, so assignments made after it are invisible to `getClientIp()`. `memory_limit` cannot bind under `USE_ZEND_ALLOC=0`. `setAccessible()` has been a no-op since PHP 8.1.                                                                                                                                       | Assert the observable the setting is supposed to change, not the setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The assertion checks the observable.                                                                                                                                                                                                                                                                                        |
| Cached copy shadows the edit                                     | A surgical `config` row edit is inert.                                                                                                                                                                                                                                                                                                                                          | Drupal reads `cache_config` first, and that bin holds its own serialized copy. A copied cache row shows the same shape across databases.                                                                                                                                                                                                                | Find every cached copy of an edited config row and assert both copies and their equality. For a copied cache row, verify `expire = -1` and identical `cachetags` in both databases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Both copies are asserted. A row that is present and rejected still pays the cost it was meant to remove.                                                                                                                                                                                                                    |
| Gate and shipped program differ                                  | The gate is green while the shipping build breaks.                                                                                                                                                                                                                                                                                                                              | Vitest resolves through vite, wrangler bundles with esbuild, and the two disagree on re-export barrels. `bunx tsc --noEmit` covers one of three tsconfig projects. `wrangler.jsonc` aliases a binary seam that vite does not apply.                                                                                                                     | `bunx wrangler deploy --dry-run --outdir=<tmp>`, `bun run typecheck`, and a spec comparing the alias key with what `src/site-do.ts` imports.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The dry run and the typecheck run the shipping path.                                                                                                                                                                                                                                                                        |
| Hand-written list of emitted values                              | An assertion that enumerates tiers, headers or states goes stale in both directions. It names values the source does not emit and omits ones it does.                                                                                                                                                                                                                           | The list is written by hand.                                                                                                                                                                                                                                                                                                                            | Export the list from `src/` and hold the const in both directions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The const is checked against the exported list both ways.                                                                                                                                                                                                                                                                   |
| Probabilistic write read as suite contention                     | `replica-invariant.spec.ts` failed with `{ table: 'sessions', statements: 1, rows: 0 }`, passed alone, and was filed as contention.                                                                                                                                                                                                                                             | `session.gc_probability = 1 / gc_divisor = 100`. PHP sweeps `sessions` on about 1% of `session_start()` calls, so a full gate throws the coin more times than a solo run.                                                                                                                                                                               | Classification, not suppression. The host runs the same `DELETE FROM sessions WHERE timestamp < ?` from `EXPIRED_ROW_RULES`, so a replica running it converges on the set the primary does. A session row write stays authoritative; a sweep of expired rows does not.                                                                                                                                                                                                                                                                                                                                                                                            | Forcing the sweep reproduces the signature exactly. Look for a probability in the code before reaching for load when a failure is intermittent and rare.                                                                                                                                                                    |
| Verification that cannot reach what it verifies                  | `gitVerifyBoot()` gates every git pull and uploaded revision, yet it passes a `.module` full of nonsense, the same file with the module enabled, and a malformed `.info.yml`.                                                                                                                                                                                                   | `DrupalKernel::boot()` builds the container from `cache_container`, so a boot reads no module file. `ModuleHandler::loadAll()` includes them during `preHandle()`. A NULL result reads as a pass, and a parse error produces NULL: `include` raises E_COMPILE_ERROR, which no `try` sees, so the run dies before a verdict prints.                      | Both halves are fixed. The rollback names the parse error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Not named in the source text.                                                                                                                                                                                                                                                                                               |
| Non-reentrant gate acquired twice                                | `/updb` hung past every timeout on a fresh object and read as a platform fault.                                                                                                                                                                                                                                                                                                 | `fetch()` runs the router inside `this.gate.run()`. A route that calls a helper which acquires the gate again waits for a release that happens only when the router returns. A helper written for `alarm()` is unsafe to call from a route unless the caller names the event holding the gate.                                                          | The rule is to name which event holds the gate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Open: the source text records no code change or spec for this case.                                                                                                                                                                                                                                                         |
| Default naming something the deployment may not have             | `/user/password` answered 500 on every site.                                                                                                                                                                                                                                                                                                                                    | `settings.php` assigned `system.mail:interface.default = cfw_mail` unconditionally. `cfw_mail` is a plugin of the `drupflare` module. `MailManager` throws `PluginNotFoundException` for a plugin id it cannot resolve.                                                                                                                                 | A `ConfigFactoryOverride` registered by the module, which yields to `smtp` when a site has `smtp`. Prefer an override to an assignment whenever the value names a plugin, a service or a theme.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Assert both directions: absent the module, the stock value survives. The override is `src/Config/MailInterfaceOverride.php` in the `drupflare` sibling.                                                                                                                                                                     |
| Per-request static no reset clears                               | After one `_drupal_ajax` request, every id on every render after it differs on every request, and a stored page stops matching a fresh one.                                                                                                                                                                                                                                     | `Html::$isAjax` sits one static over from `Html::$seenIds`. `AjaxResponseSubscriber` calls `Html::setIsAjax(TRUE)` on any `_drupal_ajax` request. `Html::resetSeenIds()` does not reset it, so `Html::getUniqueId()` keeps the `Crypt::randomBytesBase64(8)` branch for the rest of the incarnation.                                                    | Open: the Drupal core tree in `drupal-src/` has no reset for `$isAjax`. Check the neighbouring statics on the same class when fixing one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `BOUNDARY_STATE` names the carriers. `tests/integration/forms/static-sweep.spec.ts` fingerprints every static of every declared class. Its blind half compares two objects, so a carrier that moves only under an input neither object supplies reads clean on both.                                                        |
| Refusal the test harness reads as a fault                        | A spec that asserts a correct refusal fails on the browser lane's console guard.                                                                                                                                                                                                                                                                                                | Chromium logs its own console error for every non-2xx response, whether or not the page handled it.                                                                                                                                                                                                                                                     | The exemption is per test and per status: `test.use({ refusals: [401] })`. An undeclared refusal still fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `tests/e2e/browser/` specs declare their statuses. `owner-tiers.pw.ts` declares `refusals: [403]`.                                                                                                                                                                                                                          |
| Path the chain cannot satisfy, retried forever                   | `/user/password` renders correctly, yet the response is `private, no-store` because of its CSRF token. The fill declines to store it and the visitor gets 503 `warming` and re-queues.                                                                                                                                                                                          | Each fill deletes the queue row. On an idle object the loop never converges, so the symptom reads as a slow site rather than a broken page.                                                                                                                                                                                                             | A path the chain has proven unstorable is lifted out of the cold inline refusal and is not asked again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A retry loop needs a terminating observation, not just a bound.                                                                                                                                                                                                                                                             |
| Platform limit the local runtime does not enforce                | `subarray` above 2^27 bytes, the collection of a dropped interpreter, and the per-object memory ceiling behave differently on a local workerd.                                                                                                                                                                                                                                  | A green local lane says nothing about these.                                                                                                                                                                                                                                                                                                            | Emulate the platform in the spec where the behaviour is known. Settle anything else with a throwaway deploy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `tests/node/growth-glue.spec.ts` builds a view whose `subarray` throws at the same offset.                                                                                                                                                                                                                                  |
| Probe scores the site with the wrong reading                     | Corpus defects in the lane read as product gaps. A 302 to a terms page read as incompatibility, a failure was recorded under one requirer and then delivered by the lock, a prefilled required field was never sent, and a save redirected somewhere other than `/node/N`.                                                                                                      | Nearly half the defects the corpus found were in the lane.                                                                                                                                                                                                                                                                                              | Before recording a row as unsupported, confirm on the site itself (the database row, the log or the page) that the capability did not work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Not a test. The check is the site-level confirmation.                                                                                                                                                                                                                                                                       |
| Request header never reached Drupal                              | Every bearer-token route on a headless site answers as anonymous. No anonymous page comparison shows it.                                                                                                                                                                                                                                                                        | The serve path passed Drupal the cookie, `Accept`, content type and client address, and nothing else. An account journey (create, read with the returned token, update, log in, log out, delete) surfaced it.                                                                                                                                           | `forwardedHeaders()` in `src/ops/forwarded-headers.ts` hands Drupal the request's headers and clears the previous request's from `$_SERVER`. A request carrying `Authorization` renders per caller and never reads or writes the stored page, the KV tier or the edge cache. The deployment's owner token is dropped before PHP sees it.                                                                                                                                                                                                                                                                                                                          | `tests/unit/ops/forwarded-headers.spec.ts`, `tests/integration/serve/forwarded-headers.spec.ts` (a real kernel) and the chain cases in `tests/integration/serve/chain.spec.ts`. Any check that calls a copy working makes an authenticated call.                                                                            |
| Whole number bound as a REAL                                     | A PHP `0` arrives as `0.0`. Against a TEXT column, `varchar_col = 0.0` compares as `'0.0'` and matches nothing. A module that keeps an enum ordinal in a string field listed nothing on this platform while it worked on MySQL, PostgreSQL and PDO's SQLite.                                                                                                                    | `ctx.storage.sql.exec()` binds every JavaScript number as a REAL.                                                                                                                                                                                                                                                                                       | `bindIntegers()` in `src/db/integer-bindings.ts` rewrites each `?` bound to a whole number as `+CAST(? AS INTEGER)`. It sits inside the counting wrapper, so anything that classifies a statement by its text reads the original.                                                                                                                                                                                                                                                                                                                                                                                                                                 | `tests/unit/db/integer-bindings.spec.ts` and `tests/integration/write/integer-bindings.spec.ts`.                                                                                                                                                                                                                            |
| PHP extension the module needs and the interpreter does not ship | The module reaches Redis behind `extension_loaded('redis')`, and the wasm interpreter has no phpredis.                                                                                                                                                                                                                                                                          | None: the extension is absent.                                                                                                                                                                                                                                                                                                                          | `Drupal\drupflare\Shim\Redis` in the `drupflare` module stands in for the subset a Drupal module uses. Keys are stored in `key_value_expire`, with one collection per database number, so a dump carries them. `src/site/php/standin/fix.php` maps `\Redis` and `\RedisException` to it. A SQL dump does not hold keys that only lived in Redis; `drangler preview` reads those and writes them in.                                                                                                                                                                                                                                                               | `tests/integration/shims/redis-standin.spec.ts` and the Redis section of `drupflare/tests/health-suite.php`.                                                                                                                                                                                                                |
| Followed module lands beside the one it replaces                 | `/git` mounts a repository's module under `modules/custom/<name>`. A site that keeps it at `modules/mantle2` gets a second copy, and the first pull refuses because the carried files belong to another owner.                                                                                                                                                                  | The remote mount path was absent.                                                                                                                                                                                                                                                                                                                       | A remote may name a `mount`, a path inside `modules`, `themes` or `profiles`. It is checked on `add` and on every pull. Files carried from another host (`migrated/<dir>`) are taken over by the first pull that provides them.                                                                                                                                                                                                                                                                                                                                                                                                                                   | `tests/unit/ops/git/sync.spec.ts`. `vendor/` is never delivered by git, so a module that bundles its dependencies keeps the ones it came with.                                                                                                                                                                              |
| `$settings` value only `settings.php` could carry                | A site whose modules read `$settings['...']` has no way to set one on a Worker.                                                                                                                                                                                                                                                                                                 | `DRUPAL_CONFIG` reaches `$config`, and nothing reaches `$settings`.                                                                                                                                                                                                                                                                                     | `DRUPAL_SETTINGS` is a JSON object merged over `$settings` with `array_replace_recursive`, capped at 64 KiB (`src/ops/deployment-env.ts`). It cannot move the keys the Worker sets itself: `trusted_host_patterns`, the config and file paths, and `container_yamls`.                                                                                                                                                                                                                                                                                                                                                                                             | `tests/unit/ops/deployment-env.spec.ts`.                                                                                                                                                                                                                                                                                    |
| Local dev server dies on the first request after boot            | `wrangler dev` prints an empty `[ERROR]` and exits 1 during the first boot of the 98 MB database.                                                                                                                                                                                                                                                                               | See the subsection below.                                                                                                                                                                                                                                                                                                                               | `package.json` pins `wrangler` at `^4.172.1`, and `bun.lock` resolves `wrangler@4.172.1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `tests/node/release/deploy-build.spec.ts` has the two cases.                                                                                                                                                                                                                                                                |
| Platform limit written from memory                               | A replay of 1,486 chunks in one invocation on a paid plan was flagged as past the 1,000 subrequests a comment gave for paid.                                                                                                                                                                                                                                                    | Cloudflare's limits page lists 10,000 per invocation for paid (read 2026-10-16). A throwaway worker made 1,500 `ASSETS.fetch` calls in one object invocation on a paid account without an error (69 s in all, about 46 ms each), and 1,100 plain `fetch` calls the same way.                                                                            | `src/db/dump/migrate.ts` names 10,000 for paid, and the paid replay stays one invocation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The throwaway measurement.                                                                                                                                                                                                                                                                                                  |
| Weak slot under test                                             | `linear-memory.spec.ts` handed `keepSpareMemory()` a memory nothing else referenced. V8 collected it before the boot on two of the first five runs, and the boot started at the default size.                                                                                                                                                                                   | `keepSpareMemory()` holds the dropped interpreter's memory in a `WeakRef`.                                                                                                                                                                                                                                                                              | The case holds the memory until its assertions have run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `tests/integration/heap/linear-memory.spec.ts`.                                                                                                                                                                                                                                                                             |
| Bake trusts the constants it has just written                    | `scripts/bake/container.ts` skipped the rebake when `PACKED_CONTAINER_DIGEST` equalled `DRIVER_DIGEST`. It writes the first from the second, so a `site.sqlite` restored to an older bake read as current while its `cfw_packed_container` row named the older driver.                                                                                                          | The check compared two values it wrote itself.                                                                                                                                                                                                                                                                                                          | `bakeIsCurrent()` in `scripts/bake/container-current.ts` reads the driver the database records.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `tests/node/pack/container-cid.spec.ts`.                                                                                                                                                                                                                                                                                    |
| Value spliced into a double-quoted PHP literal                   | Request bodies, cookies, headers, origins and client addresses went into PHP through `JSON.stringify(JSON.stringify(x))`. A visitor could run PHP function calls, limited by `disable_functions`. With php 8.5.7 locally, `json_decode("\"x${phpversion()}y\"")` called `phpversion()`.                                                                                         | PHP evaluates `${expr}` and `{$expr}` inside double quotes, and JSON escapes neither `$` nor `{`. The same shape sat in the module enable route, the files route and the config import payload.                                                                                                                                                         | `phpSingle` (a single-quoted literal with `\` and `'` escaped) and `phpDouble` (which escapes the `$` that `JSON.stringify` leaves) in `src/util/php.ts`. `phpDouble` has 43 call sites in `src/do/fill.ts` and `src/drupal/php/{site,cron,strata,reconcile,extension}.ts`. The enable and files routes use `phpSingle`. The enable route and the stepper validate module names (`/^[a-z][a-z0-9_]*$/`, 50 characters at most) and answer 400 before any PHP runs. No `JSON.stringify(JSON.stringify(` remains under `src/` or `scripts/`. Probe ids still go through `JSON.stringify` in `src/drupal/php/site.ts`, which is safe only while they stay constants. | `tests/node/interp/php-literals.spec.ts` runs real php over seven hostile values and requires each to round-trip unevaluated. Its control is the old double `stringify` form, which evaluates. `tests/integration/paged/stepped-ops.spec.ts` sends eight hostile module names and asserts 400 with `site.run` never called. |
| Cap derived from a ledger that was empty when read               | A fresh isolate read 119,850,873 bytes (114.3 MiB) against the formula's 96 MiB (6 fresh isolates). A 75 MiB allocation by the booting request reset the object twice.                                                                                                                                                                                                          | The growth cap subtracts the JS-side bytes the ledger counts at the request from the ones it counted at the headroom measurement. The booting request chooses its cap before the mount loads, so the ledger holds no blob, and the subtraction raised the cap by 18.3 MiB.                                                                              | `growthLedger()` (`src/do/growth/cap.ts`) returns the measurement-time ledger while no mount is known, so an unread blob cannot lift the cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `tests/integration/heap/growth-cap.spec.ts`. The shape to look for is a correction term whose absence reads as a large favourable value.                                                                                                                                                                                    |
| Calibration taken in one state applied in another                | An allocation of 50 MiB right after an admin render reset the object with no governor header.                                                                                                                                                                                                                                                                                   | The 36 MiB headroom is read after the object settles, and the cap permits 32 MiB of growth the moment a render ends.                                                                                                                                                                                                                                    | Open: neither a cap that follows settling nor a lower constant is built.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | See the subsection below.                                                                                                                                                                                                                                                                                                   |
| Refusal that surfaces as `exit(1)`                               | A refused grow fails the allocator. PHP prints `[error] Out of memory` and exits with status 1, and PHP's `catch` never runs, so PHP cannot report the refusal.                                                                                                                                                                                                                 | Counting every `exit(1)` as a refusal would misreport a script that exits 1 on purpose.                                                                                                                                                                                                                                                                 | The run is classed as governed only when `ExitStatus` is 1 and the refusal counter moved during it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `tests/integration/heap/growth-cap.spec.ts`.                                                                                                                                                                                                                                                                                |
| A step restores a guard its route lifted                         | On a large module site the kernel boot and the plan alone held 95.8 MiB of the 96 MiB cap. The first step's grow was refused with "nothing it did was saved".                                                                                                                                                                                                                   | The stepper wrapped each module install in the serving phase. The enable route is an owner phase, which is exempt by design, so the step re-imposed what the route exempts. Found by the first deployed mantle2 run.                                                                                                                                    | Steps keep their caller's phase.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `tests/integration/paged/stepped-ops.spec.ts` asks for 16 MiB past the cap inside an exempt phase and expects `done`. The refusing arm is the existing cap test with the phase not exempt.                                                                                                                                  |
| Spec stubs the layer the defect lives in                         | `ops-drive.spec.ts` (since removed) stubs PHP, so the config import step never imported an entity on a real kernel. The first deployed run died on `Undefined constant ...SAVED_UPDATED`, and the second died on a call to a function in a `.module` file nothing had loaded.                                                                                                   | The stubbed layer hid the missing legacy includes and the missing module load.                                                                                                                                                                                                                                                                          | `ops-config-import.spec.ts` imports all 87 labelled entities of a migrated site on the real interpreter. Each missing call fails with `phase: failed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | A kernel op that reports the module enabled runs first, so a fatal inside an op does not read as an op that never ran.                                                                                                                                                                                                      |
| Planner compares bytes the pipeline has already changed          | `changeModuleFiles()` rewrites a module file as it stores it (the Fiber port, the generated-proxy stub, the return types). The planners compared the client's bytes with a row that differed by construction and called every transformed file modified. A second identical commit of a tree with 5 return-type files, a proxy and a Fiber file read `modified 7, unchanged 0`. | The planner compared raw client bytes with stored bytes.                                                                                                                                                                                                                                                                                                | The plan action and the commit compare the stored form, so the same commit reads `modified 0, unchanged 7, rowsWritten 0`. `changeModuleFiles()` is in `src/do/module-files.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `tests/integration/module/modify-upload.spec.ts`, case "plans a second identical commit as unchanged for every transform", which fails with the commit planned on the raw bytes.                                                                                                                                            |
| Derived artifact left behind by a changed input                  | After a sibling change, `driver-pack.spec.ts` read 36 of 37. The failing case compares the pack with `drupal-src`.                                                                                                                                                                                                                                                              | Repacking the driver moved `assets/driver.json` and `src/ops/driver-digest.ts`, and `drupal-src` still held the old module bytes. The baked `cache_container` row names the old driver. The reconcile step `container-driver-digest` drops that row, so the first boot rebuilds it, at a cost in speed. A regenerated pack leaves the boot image stale. | Each recovery is a rebuild step: `build:local --only=... --force` and `bun run assets:drupal:bootimage`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `tests/node/pack/driver-pack.spec.ts`, and the specs that compare an artifact with its input. `modify-upload.spec.ts`, case "makes the extension lists rediscover", fails with "rerun `bun run assets:drupal:bootimage`" when the image is stale.                                                                           |
| State shared across tests by one object                          | `site.env` is one object for every site in a workers-pool spec file, so `Object.assign(site.env, vars)` leaks a variable into every test that follows it in the file. A control arm read as off because the clock was still installed, and `STEPPED_OPS` made a control answer 202.                                                                                             | `site.env` is shared state across tests in one file.                                                                                                                                                                                                                                                                                                    | The specs that touch these variables name them on every run and restore them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | The boot golden case (`tests/fixtures/boot-golden.json`) does not restore `ARGON2`, `MEMORY_CACHE_BINS`, `DRUPAL_ENV_GREETING` or `PW_DIAGNOSTICS`.                                                                                                                                                                         |

### Dev Server Exit on the First Request After Boot

On the 98 MB database, the first render finishes and the alarm then boots a second interpreter for about 2.6 s. A request that arrives in that window gets "Network connection lost" and ends the dev server. A request 0.2 s or 2 s after the render dies; a request 4 s or 12 s after is served. The same bundle driven through Miniflare directly, with no ProxyWorker and no inspector, answers the racing request 200 after 3.5 s. A minimal Durable Object with a 3.4 s synchronous alarm does the same. A stock site on a current container has no such window: a request 0 s after the first render answered in 53 ms on 4.127.1. The window showed on a migrated site, whose first render rebuilt the container before the alarm booted again.

Wrangler 4.129.0 dies and 4.129.1 serves; the bisect ran over 4.127.1 to 4.151.0. The 4.129.1 changelog names the cause as workers-sdk #15252, where a request arriving as an idle internal connection closes took the whole dev server down. Local observability, memory (workerd peaks near 320 MB), disk, the replay and the alarm code are not the cause. drangler restarted the dev server two or three times in the measurement, with the worker cleared at each step.

### Headroom Calibration Readings

The 36 MiB headroom is what the ladder reads after the object has settled. The cap permits 32 MiB of growth the moment a render ends. Read with no settle, the ladder gave 28, 16 and 36 MiB after an admin page and 16, 16 and 48 after a flush (n=3 each), so 4 of 6 readings were below 36. An allocation of 50 MiB right after an admin render reset the object with no governor header. Closing this needs a cap that follows settling or a lower constant. Neither is built.

## Measurement Rules

Read these before producing a number. Each rule carries the case that earned it. Most verdicts in this project moved because the instrument was wrong, so suspect the instrument first.

1. **An absolute CPU figure comes only from `cpuTime` on a deployed worker.** The clock does not advance across a synchronous `php._run()`, so a delta from in-PHP `microtime()` or from `Date.now()` around one reads 0 or a plausible wrong number. 114 ms was once reported for a 1,374 ms invocation. A local `wrangler dev` wall clock cannot reliably order two profiles, and it understated a deployed PHP render by roughly 5x. Say "local wall clock" or do not say it.

   1b. **The rule concerns synchronous PHP, not `Date.now()` as such.** A delta spanning I/O is usable. An `x-worker-ms` delta bracketing `stub.fetch()` tracked the platform's `wallTimeMs` to within 1 ms on every arm of a deployed run (n=78-80, 2026-08-30). The wider form of the rule had discarded a working instrument.

   1c. **`cpuTime` is 1 ms granular.** A reading of 1 ms bounds an invocation at or below 1 ms. It does not measure 1.0 ms and cannot confirm or refute a sub-millisecond claim.

2. **State an n and a spread.** The 400-600 ms bimodality once asserted here did not reproduce across 640 client-side requests against a continuously driven warm object (2026-08-30). Exactly two samples exceeded their arm's median by more than 300 ms, and both were attributable to a specific alarm or render. It may hold for cold or first invocations, where it was first seen. As a standing property of the platform it is unverified; re-observe it before designing around it.
3. **`wrangler tail` omits `durableObject` events** unless asked for them, and Observability's `calculations` view omits zero-valued groups. Read the `events` view where the expected answer is "below the meter's resolution".
4. **Never call `Database::startLog()`.** It changes what is being measured.
5. **Benchmark inside a PHP closure and name which cache bins were emptied.** "Warm render" and "cache hit" are different measurements even when both are warm. `dynamic_page_cache` alone is not the gate for a shell harvest; the `render` bin is.
6. **A subtraction is only as good as its subtrahend.** Check what the number being subtracted measured before trusting the difference.
7. **A probe that cannot fail is not a probe.** A probe for state survival must exercise state captured before the event, never state re-resolved after it.
8. **Count both halves.** An instrument attached to one layer measures that layer, not the system.
9. **Size a chunk by the meter that binds it, and name that meter.** A chunk sized against storage while CPU is the binding cost passes its own test and fails the real one.
10. **Run the self-control first, and interleave the arms.** A harness loading one binary as two arms is 1.000x by construction; what it prints is its resolution.
11. **Quantisation reads as equality.** Where a step function sits between the quantity and the reading, identical values mean the rung is wider than the difference, not that the difference is absent.
12. **`PLAN=free` is this project's variable, not Cloudflare's plan.** A deployed run on a paid account measures cost, which is plan-independent, and never enforcement. The free CPU cap also has a burst allowance: one large request succeeds where the same request repeated fails 11 of 15.
13. **Two artifacts are comparable only in the same mode.** Where the thing compared exists because of a condition (an emptied bin, a flag, a cold cache), produce the other side under that same condition, or the structural difference reads as a finding. Shell verification cost three comparators to this. A shell has BigPipe holes only because harvesting empties the `render` bin, so its personalised regions never aggregate their `#attached` libraries into the head, and an ordinary render of the same page carries a different asset set by construction. The diff pointed at offset 3407, `action-links.css` against `block.css`, which looks like a defect and is a mode mismatch. Harvesting both sides made them equal byte for byte.
14. **A load arm must not start its clock before its own warm-up.** The scaling harness set `until = now + SECONDS` at the top of the arm and warmed the pool afterwards, so the warm requests spent the window they prepared for. The N=2 arm ran 12 connections for whatever remained of 15 s, collected 96 responses where 240 were expected, divided by a short elapsed time, and reported higher throughput than the N=1 arm. A throughput is a ratio and both halves moved, so nothing in the output looked wrong.
15. **An ascending arm order is a warming ramp.** Running 1, 2, 4 in sequence puts later arms on objects that have served more, so a per-site figure that rises with N is partly drift. It read 5.16 then 6.57 req/s per site at N=1 and N=2, where offered load per site is identical by construction. Run the arms in both orders and compare.
16. **Serveable is not quiet, and quiet is not idle.** A Durable Object is single-threaded and a fill batch holds it for the whole batch (`fillBatchSize` pages; there is no separate wall-time lever), so an arm read through a draining alarm chain reports housekeeping as service time: 2,742 ms against 214 ms on the same site in the same minute. The settle must watch the fill queue. An idle object re-arms forever by design, so `alarmFirings` never goes stationary and a settle keyed on it waits out its deadline and reports the object busy.
17. **A true mechanism is not automatically the mechanism in front of you.** A replica arm came back with lanes 1 to 3 answering nothing (2026-09-14), and the symptom was attributed to affinity: an anonymous one-machine generator keys on its own address and cannot spread across a pool. That mechanism is real, reachable by reading the router, and explained the symptom well enough to stop the search. It was not what happened. The arm drives authenticated requests, which key on the path, and the router's own FNV-1a over its eight paths covers 4 of 4 buckets at 3 lanes. The cause was admission: a lane lists `state:system.private_key` as mandatory state, Drupal mints it lazily on the first render carrying a CSRF token, and a site migrated with `/firstrun` run has none. On a local rig the same three lanes sat at `CREATED` through 40 provision steps each, then reached `VERIFIED` in 1 step each once a single `/user/login` render had minted the key. A plausible cause that fits the symptom ends the investigation, which makes it the most expensive kind of wrong. Where the question is arithmetic, such as whether N keys can cover M buckets, compute it against the real hash; that took twenty lines.
18. **An on-off gap inside the A/A gap is an unresolved cost, not a zero.** The slice rollback comparison ran 60 renders per arm with an A/A arm for each side, and `cpuTime` medians read 7, 8, 8 and 9 ms. The on-minus-off gap was 1 ms in both pairs and the A/A gap was 1 ms, so the run could not separate the arms, and a cost below the 1 ms meter is not excluded. Run the A/A arm with every comparison and quote the gap against it.
19. **A 200, or a body equal to native's, does not show PHP ran.** Four cases from one day. A single request through the full route returned a body equal to native's and was a `cfw_page` hit. A fresh interpreter that only called the kernel boot read 6.1 MiB in use with no Drupal loaded and failed the next call on undefined legacy constants. A control for a class-load test passed with nothing loaded, because a fatal inside the op reads the same as an op that never ran. A site that answered 500 after its modules enabled had passed every enable call on the old container. Each needs a witness that the code under test executed: a row, a header, a counter that moved.
20. **A probe has to force the mechanism it tests, and a counter says whether it did.** A 32 MiB allocation never refused, 10 of 10, because it fit inside the 64 MiB the interpreter already held and never grew linear memory. A refusal needed 100 MiB. A stock admin page did not reach a 72 MiB cap either, so the refusal was forced with a probe controller. Read `growthRefusals` or the response header before concluding anything from a request that answered normally.
21. **Record the response headers and the page marker of every 5xx.** A Thunder run's `cache rebuild` answered 503, and the record could not say whether the governor refused it or the platform reset the object. The headers were not kept, and the refusal log exists only under `MEMORY_TRACE=1`. The run record counts each run's 5xx answers by cause: growth-refused header, object-reset page, neither.
22. **Identify a deployed run by the commit and a digest of the working tree.** A streak of three passes is three passes of one build only if the build did not change. Three farmos passes ran on three different uncommitted trees that shared one release label. The record carries `HEAD+<digest of the diff>`, the patches that did not apply, the advisories blocked off and the constraints relaxed.
23. **Quantities named memory are not interchangeable.** `brk` is the heap end, demand. `linear` is `brk` rounded up by the growth rung, which added 12.6 MiB of slack to a 60.6 MiB `brk`. The meter is the platform's per-invocation row. On the Drupal census linear peaked at 73.3 MiB while the meter read up to 174.0 MiB. State which one a figure is, and compare a meter only to a meter.
24. **A redeploy with a changed variable does not restart a running object.** The alarm chain keeps the old instance and its old environment, so a cap deploy read the old cap until the isolate was replaced. Replace the isolate and read the variable back from `/serve-stats` before measuring.
25. **A duration computed in PHP is modelled once the virtual clock is on.** `renderMs`, a lease, a batch's time test and the stepper's budget all read a clock that advances by calls times a constant, 0.13 ms by default. On one deployed queue run that constant turned 3.49 s of CPU into 14.8 s of virtual time, about 4 times too much. Quote CPU from `cpuTime` and call a PHP duration modelled.

## Repository Layout

The table lists the directories that matter for reading this report. `docs/getting-started/repository-layout/index.md` states how every path arrives on a clean clone, `docs/getting-started/building-from-source/index.md` is the release and build procedure, and `docs/configuration/index.md` lists every variable and binding.

| path                                      | what it holds                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/site-do.ts`                          | the Durable Object that runs PHP; its concerns are split into `src/do/` (routes, alarm phases, growth, fresh, boot)                              |
| `src/site.ts`                             | the front worker; its concerns are split into `src/site/` (edge cache, routes, memos, shims, PHP fragments)                                      |
| `src/env.ts`                              | every variable this worker reads, with what each costs if it is wrong                                                                            |
| `src/drupal/php/*.ts`                     | PHP composition helpers; `site.ts` there is the render path                                                                                      |
| `src/site/php/`                           | the PHP fragments as real files, packed by `scripts/gen/assets.ts` into `src/site/generated/assets.ts`                                           |
| `src/runtime/`                            | the mount, the lazy filesystem, the interrupt mask, the gate, the virtual clock and the binary seam                                              |
| `src/db/`                                 | codec bridge, chunked migration, export and import, durable files, heap store, write tally                                                       |
| `src/elastic/`                            | the paged interpreter's stores, pager and page codec                                                                                             |
| `src/ops/`                                | cron, sliced updates, plan and thresholds, health ladder, identity, mirrors, setup pages                                                         |
| `src/ui/`                                 | the `/_cfw` owner surface                                                                                                                        |
| `src/wordpress/`, `src/joomla/`           | the WordPress and Joomla seams                                                                                                                   |
| `assets/drupal/`                          | the packed standard tree and `site.sqlite` (5,832,704 bytes)                                                                                     |
| `assets/drupal-pf/`, `assets/drupal-sql/` | the per-file pack the object mounts and the migration chunks; they arrive through `bun run hydrate` from a release                               |
| `assets/core/`                            | the browser-fetchable Drupal tree, served by Workers Assets                                                                                      |
| `assets/driver.json`                      | the Drupal modules that execute, packed from the sibling repositories                                                                            |
| `.interp/`                                | the shipping interpreter; the build has no decoder step                                                                                          |
| `drupal-src/`                             | the installed Drupal site the packers read; not committed                                                                                        |
| `scripts/`                                | `pack/`, `gen/`, `bake/`, `build/`, `release/`, `fetch/`, `publish/`, `lift/`, `contrib/`, `check/`, `hydrate/`, `measure/`, `e2e/` and the rest |
| `docker/compose.yml`                      | the test rig, ten services pinned by digest                                                                                                      |

Sibling repositories hold the rest: `drupflare` (the capability module), `rom` (the `cfw_do_sqlite` driver), `phasm` (the wasm build toolchain), and `cartridge`, `durabledb` and `stream-http` as packages.

`assets/drupal/site.sqlite` has a producer: `scripts/drupal/install-site-db.php`, run by `bun run build:site-db` (recipe in `docs/architecture/database.md`). `assets/drupal-pf` and `assets/drupal-sql` need a native PHP Drupal bake, so a clean clone gets them only from a published release payload. `ARTIFACT_SPECS` in `tests/artifact-specs.ts` excludes the specs that assert them when they are absent, and the lane prints what it dropped.

The probe instruments under `src/probes/` were removed on 2026-12-26, along with `vendor/`, which held the hand-built php-wasm binaries. Earlier figures that cite a probe stand as measured, and the probe is in the last commit before the removal. The `vendor/` binaries are in the `drupflare-cdn` R2 bucket under their old paths (`docs/getting-started/repository-layout/paths.md`).

## Verifying the Tree

```sh
bun install       # restores the interpreter from the CDN, sha256-verified
bun run test      # vitest: --project=workers --project=node
bun run typecheck # all three tsconfig projects; bare `tsc` covers one
bunx prettier --check .
bun run check:reachability   # which modules the edge imports; which are dead
bun run release:check        # the shipping bundle against the 64 MiB uncompressed limit
bun run assets:drupal:driver # repack after any change in a sibling repo
bun run backup:verify        # 35 live and 6 archived CDN keys, no credentials
```

Three vitest projects exist because workerd cannot run `node:child_process` or `node:fs`. `workers` runs in workerd, `node` runs what needs a real PHP binary or filesystem, and `e2e` needs a server and is excluded from `bun run test`. Every command prints its own total; run it rather than quoting a count from this document.

The PHP suites live in the sibling repositories and are the authority on their own module:

| suite                                                            | repo           |
| ---------------------------------------------------------------- | -------------- |
| `php tests/health-suite.php`                                     | `../drupflare` |
| `php tests/cfw-tcp.php`                                          | `../drupflare` |
| `php tests/solarium-transport.php`                               | `../drupflare` |
| `DRUPAL_ROOT=<worker>/drupal-src php tests/load-classes.php`     | `../drupflare` |
| `DRUPAL_ROOT=<worker>/drupal-src php tests/run-driver-suite.php` | `../rom`       |
| `DRUPAL_ROOT=<worker>/drupal-src php tests/run-installer.php`    | `../rom`       |
| `DRUPAL_ROOT=<worker>/drupal-src php tests/pdo-shim.php`         | `../rom`       |

`run-installer.php` drives Drupal's own installer against the driver with core's sqlite driver as a child-process control. It needs a real filesystem, so it is sibling-only. This repository's gate checks the siblings out with no `composer install`, so a suite or fixture that needs `drupal/core` must search `../../drupal-src/vendor/autoload.php` as well as its own `vendor/`, and supply `Drupal\drupflare\` itself.

The rig is `docker/compose.yml`: ten services pinned by digest (GreenMail, PostgreSQL, MySQL, Redis, Gitea, Forgejo, GitLab CE behind `--profile heavy`, Keycloak, syslog and SeaweedFS). `tests/e2e/README.md` has the commands.

Deploys use a `cfw-*` name and are torn down immediately, and the worker list is verified back to its prior baseline.

## Design Records

The reasoning behind source comments that the v1.0.3 comment pass cut to a line or two now lives in `notes/design-records.md`, word for word, grouped by the file each record was attached to. A record is an alternative that was tried or proposed and why it lost, a contract (what a crash leaves behind, what a caller may rely on), or the measurement that set a constant. Each record describes the code as it stood when the comment was written; a Superseded note marks the part later work made wrong. The measurements and mechanisms those records cite are in the sections above.

## Open Items

Every section above keeps its own open items beside the claim they limit. This table lists the ones that decide the most, so a reader can find them without a full read. An item here is unmeasured, unverified or unreconciled; none is a refuted mechanism.

### Unmeasured

| item                                                                                                             | what is missing                                                                                                                                                                    | where                                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Share of requests that meet a cold boot                                                                          | no deployed read of `coldOfTraffic` per site                                                                                                                                       | [Boot](#boot)                                                                     |
| WordPress cold boot, share meeting one, wasm penalty, VPS comparison, joules                                     | no instrument has run on WordPress                                                                                                                                                 | [WordPress Measurements](#wordpress-measurements)                                 |
| Deployed WordPress publish-to-fresh bound                                                                        | deployed readings miss the 8 s project bound (13.9 to 21.1 s on 2026-11-23; median 12.1 s on 2026-11-30, the later soak); cause open, see the render-cost question in wordpress.md | [WordPress Measurements](#wordpress-measurements)                                 |
| Where the free Worker CPU limit sits between a 1.5 s burn and a ~180 ms image transform                          | no probe between the two workloads                                                                                                                                                 | [Free Plan Ceilings](#free-plan-ceilings)                                         |
| Rollback cost below the 1 ms meter                                                                               | the on-off gap sits inside the A/A gap; commit latency of a slice with thousands of rows is not measured                                                                           | [Slice Rollback (Tier 0)](#slice-rollback-tier-0)                                 |
| Config import, Thunder and WordPress under the growth governor                                                   | not run                                                                                                                                                                            | [The Growth Governor](#the-growth-governor)                                       |
| mantle2 install at 23.8 to 35.9 s under stepped operations                                                       | six hypotheses, none tested                                                                                                                                                        | [Stepped Operations (Tier 1)](#stepped-operations-tier-1)                         |
| Deployed cost of a shared boot image, the first request of a fresh site, and the share of sites an image matches | not measured                                                                                                                                                                       | [Shared Boot Image](#shared-boot-image)                                           |
| Reset rate with `COLD_PACK` on                                                                                   | not measured; the pack is inert until a cartridge reads `SQL_PACK_SOURCE`                                                                                                          | [Real Workloads](#real-workloads)                                                 |
| Replica scaling past 16 lanes on the routed path                                                                 | the 4-lane and 32-lane cells are withheld; 64, 128 and 192 lanes did not complete                                                                                                  | [The Routed Pool](#the-routed-pool)                                               |
| Replicated Drupal ratios are a floor                                                                             | each arm was scored on surviving runs only; re-measure with readmission not done                                                                                                   | [The Scaling Curve on Replicated Drupal](#the-scaling-curve-on-replicated-drupal) |
| One object's roughly 2x decay after about 180 requests, and the 18% lower N=1 reading on paid                    | not attributed                                                                                                                                                                     | [Replica Scaling](#replica-scaling)                                               |
| Deployed recalibration of the virtual clock constant (0.13 ms per call)                                          | the default reads about 4 times too high on one queue run                                                                                                                          | [The Clock](#the-clock)                                                           |
| TAILCALL size cost on the shipping raw bundle; an idle-boot reading for the 1,024-page binary                    | measured only on earlier bundles                                                                                                                                                   | [Bundle Size](#bundle-size)                                                       |
| The 203 MiB platform meter line on a cold Thunder run                                                            | untested                                                                                                                                                                           | [Real Workloads](#real-workloads)                                                 |
| Anachron performance, legacy cache tag hit rate, and PHPCompatibility blind spots                                | no figure claimed; unmeasured, not zero                                                                                                                                            | [Anachron](#anachron)                                                             |

### Unverified or Assumed

| item                                                   | status                                                                                                                                    | where                                                           |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| A 200 ms native PHP render in the VPS cost comparison  | assumed; the weakest number in that model                                                                                                 | [Replicas Against a VPS Lane](#replicas-against-a-vps-lane)     |
| Cost crossover prices                                  | derived from list prices; the price sheet was not read                                                                                    | [Cost Crossover Against a VPS](#cost-crossover-against-a-vps)   |
| 467 ms authenticated service time used for pool sizing | derived across instruments; an upper bound                                                                                                | [What a Replica Buys](#what-a-replica-buys)                     |
| Outbox duplicate window                                | the `Message-ID` rejection is read from Cloudflare's header reference, not tested                                                         | [Outside Effects on the Outbox](#outside-effects-on-the-outbox) |
| Stack size of the current interpreter pin              | the 32 MiB figure is the build default, not a measurement                                                                                 | [The Interpreter Pin](#the-interpreter-pin)                     |
| Platform figures quoted from Cloudflare documentation  | 5,000 Images transformations a month, 13,000 GB-s a day, the 100,000 request quota and R2 Class B limits are not read from the repository | [Free Plan Ceilings](#free-plan-ceilings)                       |
| Upstream `efree` for `vrzno_expose_callable()`         | owed at the next interpreter build                                                                                                        | [Real Workloads](#real-workloads)                               |

### Unreconciled Figures

| quantity                               | readings kept                                                                                                                                                              | where                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Whole-render wasm to native gap        | 4.4x (23 ms against 5.20 ms) and 5.64x (22.58 ms against 4.003 ms with the memo disabled); open, both 2026-08-30 with different native denominators (5.20 ms and 4.003 ms) | [Where Render CPU Goes](#where-render-cpu-goes)                     |
| Tier 2 closure                         | the text closes the elastic tier; `src/do/elastic.ts` is live and Keel runs it by default (`ELASTIC_TRIGGER=refusal`)                                                      | [The Elastic Interpreter (Tier 2)](#the-elastic-interpreter-tier-2) |
| Rows written per warmed object per day | 13,680 (pre-pack basis) and 10,896 (after the checkpoint change)                                                                                                           | [Free Warmth Ceiling](#free-warmth-ceiling)                         |
| Conservative regeneration arm          | 10,866 and 10,869                                                                                                                                                          | [Free Plan Ceilings](#free-plan-ceilings)                           |
| wasm64 blended CPU against wasm32      | 1.030x (undated table, line 2365) and 1.027x (re-measured 2026-09-07, line 2371); open                                                                                     | [The Interpreter Build](#the-interpreter-build)                     |
