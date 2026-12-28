# WordPress

WordPress 7.1.4 runs the same way Drupal does: PHP 8.5 as WebAssembly inside a Durable Object, with the object's own SQLite as the database. This page says what runs, how it differs from Drupal, and every figure read so far with its n, plan and date. A figure labelled `measured` came off an instrument; `derived` is arithmetic over measured inputs and assumed weights.

## What Runs

A WordPress site answers its front page, `/wp-admin/`, login, the REST API, `admin-ajax.php` and cron from the object, with `wpdb` ending at `ctx.storage.sql`. A plugin page that ends in a bare `exit()` answers with the output it printed and the status PHP set. The build selects it with `CMS=wordpress`; see [Site Identity](../configuration/site-identity.md#cms).

| piece              | what it is                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| database seam      | a `wpdb` subclass shipped as `wp-content/db.php`; a MySQL-to-SQLite translator written in TypeScript runs on the host                                           |
| pack               | WordPress core and its bundled themes in one read-only pack, a database baked by WordPress's own installer, and seven shim classes for outbound HTTP and images |
| browser files      | published through Workers Assets from `assets/wordpress-site/`; see [Static Assets](../configuration/serving/static-assets.md#wordpress-assets)                 |
| plugins and themes | delivered by the host from a pinned registry; see [WordPress Packages](../configuration/operations/wordpress-packages.md)                                       |
| page cache         | on by default; see [Page Cache](../configuration/serving/page-cache.md#wordpress_page_cache)                                                                    |

Build and run one locally:

```bash
bun run build:local -- --cms=wordpress
bun run dev:wordpress
```

WordPress Multisite is refused by name. The behaviour that differs from stock WordPress is on [Limitations](limitations.md): outbound requests, mail, the object cache and cron.

## Differences From Drupal

|                    | Drupal                                                  | WordPress                                                                                   |
| ------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| database           | `cfw_do_sqlite` driver replaces Drupal's database layer | `wpdb` subclass plus a host-side translator                                                 |
| interpreter        | stays resident between requests on a warm object        | dropped after every render; WordPress cannot serve a second request in the same interpreter |
| render shape       | a warm render reassembles from cache bins               | no bins, so every fill is a full render                                                     |
| module delivery    | `/install`, `/modify`, git remotes                      | `/wp-packages` with receipts, one transaction each                                          |
| discovery document | published                                               | answers 404, the format has no kind for WordPress                                           |
| pack blob          | 12.41 MiB                                               | 7.07 MiB                                                                                    |

## Measurements

Each row is one instrument on one plan. Do not set a Drupal figure against a WordPress one unless the instrument and the plan match.

| quantity                                                         | figure                                                                                                                            | n and spread                                        | plan, date               | label      |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------ | ---------- |
| statements translated against pinned MySQL                       | 2,372 of 2,372                                                                                                                    | 2,372                                               | local, 2026-11-18        | `measured` |
| differential against the upstream SQLite plugin and native MySQL | 0 unexplained differences                                                                                                         | 1,849 statements                                    | local, 2026-11-22        | `measured` |
| slug lookup on a 20,000-post model                               | 3 rows read, was 11,002                                                                                                           | fixed-seed model                                    | local, 2026-11-22        | `measured` |
| uncached front page, object CPU                                  | about 1.0 to 2.0 s; the two runs differ by 2x and the cause is unknown                                                            | two runs, n=10 and n=5                              | student free, 2026-11-18 | `measured` |
| uncached front page, wall                                        | 1.1 to 2.3 s; run one p50 2,250 ms, min 1,830, max 3,061                                                                          | n=10 in run one                                     | student free, 2026-11-18 | `measured` |
| cached hit, object CPU                                           | 0 ms; wall median 4 ms                                                                                                            | n=9                                                 | student free, 2026-11-18 | `measured` |
| fill wall by route                                               | home 2,517, post 3,481, page 2,187, category 2,324, feed 1,956 ms                                                                 | one fill per route                                  | paid, 2026-11-23         | `measured` |
| cached hit wall by route, p50                                    | home 11, post 4, page 78, category 4, feed 3 ms                                                                                   | n=10 per route                                      | paid, 2026-11-23         | `measured` |
| whole request from the boot image, median (range)                | 739 ms (713 to 814) against 2,387 ms (2,225 to 2,899) without it                                                                  | n=5 per arm, two workers at once                    | paid, 2026-11-30         | `measured` |
| rows written per fill                                            | median 15, range 5 to 124; a publish wrote 55                                                                                     | one fill per route                                  | paid, 2026-11-23         | `measured` |
| `cpuTime` p50 by route                                           | front 1,715, login form 1,083, login POST 3,106, admin 1,791, new post 2,214, REST posts 1,124, cron 1,276, media upload 1,533 ms | n=3 per route                                       | paid, 2026-11-23         | `measured` |
| free regeneration ceiling                                        | 45,138 renders a day, bound by duration; rows would allow 89,104                                                                  | assumed weights, 2.25 s a fill from one run of n=10 | model, free              | `derived`  |
| free serving ceiling                                             | 100,000 requests a day, bound by Worker requests                                                                                  | model                                               | model, free              | `derived`  |

The uncached render sits at Drupal's cold-bins order (2,127 ms, `measured`, n=10) and not at its warm render (38 to 60 ms). The local wall time of a render is 0.47 to 0.6 s, so a deployed render takes 2.3 to 10.9 times as long, and the cause is not found. Reproduce the two ceilings with the archived `scripts/measure/free-envelope.ts`; the 2.25 s is an input taken from a deployed run, not a result of the model.

### Memory

The route census drives twelve stock WordPress routes on a deployed paid worker with the memory governor at its default.

| reading                       | figure                                          | n and spread                                     | plan, date       | label      |
| ----------------------------- | ----------------------------------------------- | ------------------------------------------------ | ---------------- | ---------- |
| interpreter linear memory     | 64.0 MiB on every route; cron 64.7 MiB          | 34 drives, n=3 per route (plugin activation n=1) | paid, 2026-11-23 | `measured` |
| platform meter, per route p50 | 109.9 to 134.8 MiB; plugin activation 149.8 MiB | same                                             | paid, 2026-11-23 | `measured` |
| refusals and resets           | none; no incarnation changed                    | same                                             | paid, 2026-11-23 | `measured` |

An earlier census (12 routes, n=5, 2026-11-22, paid) read the interpreter at 69 to 91 MiB and the meter at up to 200.7 MiB on the single-post route, 2.3 MiB under the 203 MiB kill line. It ran on an earlier build, and shared minute rows can inflate a meter reading. The later table is the current build's. The WordPress interpreter is dropped after every render, so its linear figure is per render. The growth governor has no WordPress reading; see [Runtime](../configuration/runtime.md).

### Prerender Lane

Deployed 2026-12-27 on a paid account (runs r5 and r6). Kept plans answer signed-in views at a client median of 103 ms (n=18, range 42-508), with 2 ms of front CPU and no PHP. A lane job takes a median of 7.7 s of CPU, the most of the three CMSs, and writes no rows. The lane peaked at 219.1 MiB on the platform meter and logged two exceeded-memory errors on its first render. Details are in [Prerender Lane Measurements](../configuration/serving/page-cache.md#prerender-lane-measurements).

## Page Cache

The page cache stores an anonymous page and replays it without starting WordPress. An authenticated response never enters it. It was checked by soak and by a write-to-fresh contract.

| check                                                                        | result                                                                                                                 | n                     | environment, date | label      |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------- | ---------- |
| two soaks of 4,400 operations                                                | no stale content after a purge; clean restart arm in both                                                              | 2 soaks               | local, 2026-11-22 | `measured` |
| one stale `/feed/` answer from the edge                                      | did not recur; unexplained                                                                                             | 1 answer              | local, 2026-11-22 | `measured` |
| soak of 1,500 operations, final code                                         | publish median 1.2 s, max 2.3 s; edit max 1.7 s; trash 1.7 s; option change median 5.4 s, max 9.7 s                    | one run               | local, 2026-11-22 | `measured` |
| six-route publish until fresh, with the 25 ms yield and visitor quiet window | 3.7 to 5.6 s, median 4.5 s, down from a median of 29.3 s                                                               | n=10 and n=6          | local, 2026-11-22 | `measured` |
| publish until fresh, deployed                                                | 13.9, 15.3 and 21.1 s in the soak that finished; other readings of 22 to 55 s are unexplained                          | a few runs            | paid, 2026-11-23  | `measured` |
| publish until fresh, deployed soak of 800 operations                         | median 12.1 s, max 17.4 s; edit median 7.3 s, max 12.5 s; no 22 to 55 s reading and no theme switch over 15.1 s (n=20) | 18 publishes, 7 edits | paid, 2026-11-30  | `measured` |

The 8 s publish bound and the 6 s edit bound are a project contract: one second per route a write names plus two seconds. A publish names six routes and an edit four (the archived `scripts/wp/cache/soak.ts`). The contract was sized from local render times, where a six-route publish takes a median 4.5 s, about 0.75 s a route. No code defines it. The soak's own bound is three seconds per render plus two seconds, which is 23 s for a six-route publish (`scripts/wp/cache/soak-core.ts:290`). The local soak meets the contract. The deployed readings do not. A deployed render takes 1.1 to 2.3 s (the uncached front page on a student free account, 2026-11-18, line 48; the paid soaks do not report a per-render cost), and PHP runs synchronously inside the object, so a render holds the object and queued requests wait (`src/ops/meters/plan-profile.ts`, the paid profile note). Six serial renders therefore need 7 to 14 s before any background work. Why a deployed render costs more than the local figure is open. A deployed-tax run is in progress and has no result yet. In the 2026-11-30 soak all 18 publishes and all 7 edits ran over that bound, and none ran over the wider bound the soak applies (three seconds per render, 23 s for a publish). A publish purges 19 of 20 stored rows even with neighbour tagging. After a wholesale purge the first visitor of each page waits for one render, 2 to 3.5 s deployed; `AGED_SERVE_MAX_MS` brings the old copy back.

## Free Plan

The free plan runs WordPress. Two deployed runs on a student free account answered the front page, login, admin and REST routes, and a cached hit cost the object no CPU. The 10 ms CPU cap does not fail a Durable Object invocation, and an uncached render of 1 to 2 s completed in both runs. Two limits shape the plan:

- Regeneration is bound by duration at about 45,138 renders a day, against 50,916 for Drupal, which is bound by rows. Both are `derived`.
- `COLD_PACK` is off for WordPress on free, because every WordPress request mounts a fresh interpreter and a staged pack adds 147 to 281 row reads to each one. With the pack staged, the free read bound would be about 14,100 renders a day against 26,500 (`notes/memory-and-isolates.md`, local, 2026-11-23). That figure is the staged-pack case, so it does not conflict with the 45,138 above. See [Runtime](../configuration/runtime.md).

A deployed cached run on a free account has not been read, so the render fraction that prices the page store is not known for WordPress.

## Plugins and Themes

The registry in `config/wp-plugins.yml` pins 64 plugins by archive digest, and each entry's `why` line says what it is expected to exercise. Most carry "to confirm": the lines are expectations read from plugin descriptions, not results. Only Classic Editor, at 1.6.7 and 1.7.0, has been driven: in a local `wrangler dev` run it was installed at 1.7.0, activated in a browser, updated to 1.6.7 and rolled back (n=1). Every rule in `readZipPackage()` has a hostile-archive case in `tests/unit/wordpress/zip.spec.ts`, as do the size limits. The 14 repositories in `config/wp-corpus.yml` are all `pending` in the config. The local lane has driven one of them, bedrock, which reads verified on 2026-12-17 in [compatibility.md](compatibility.md); the other 13 have no run. No set of real sites or plugins has been run, so this page makes no claim about which plugins work. A plugin that calls `curl_*` directly, or one that sends a statement the translator refuses, will fail; the translator accepts Action Scheduler 4.2.0's claim statement, and the remaining Action Scheduler differences are listed in [limitations](limitations.md).

## Joomla

Joomla 6.2.0 installs through its own CLI installer and answers a front page and the administrator login from a local PHP server, with the database a SQLite file behind the translator. It also runs in a Durable Object under `CMS=joomla`, which [Joomla](joomla.md) describes; the figures below are the local-server readings of 2026-11-30, and no memory reading of Joomla exists yet. The Joomla build unpacks the pinned Full Package into `joomla-src/`.

The driver is `Joomla\Database\Cfw\CfwDriver` in the `drupflare` sibling (`src/Joomla/`). It reports itself as a `mysql` server so extension SQL takes its MySQL branch, sends each statement through the same bridge `wpdb` uses, and replaces Joomla's `mysqli` driver through Composer's class map, with no change to a Joomla file.

| reading                                                 | figure                                                                                                                   | n and spread                                                              | environment, date | label      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ----------------- | ---------- |
| installer SQL through the translator                    | 147 of 147 statements after five rewrites; four constructs are refused before them                                       | 3 files                                                                   | local, 2026-11-30 | `measured` |
| CLI install through the bridge driver                   | 928 statements, 2 refused (`ALTER DATABASE`, which the installer ignores), 76 tables                                     | one install                                                               | local, 2026-11-30 | `measured` |
| baked tables against the same installer on native MySQL | 75 of 75 equal; the session table is skipped; three columns blanked (password hash, two scheduler seed times)            | one install each; 73 of 75 equal with nothing blanked beyond install time | local, 2026-11-30 | `measured` |
| front page and administrator login                      | 200 each, 0 refused statements; a session cookie and `Cache-Control: no-store` on both                                   | one request each                                                          | local, 2026-11-30 | `measured` |
| `/api/index.php/v1/*` routes                            | 404 `Resource not found` on three routes, 0 refused statements; cause found later: `live_site` ([Joomla](joomla.md#api)) | three requests                                                            | local, 2026-11-30 | `measured` |
| update scripts through the translator                   | 13 of 50 statements refused: 7 `JSON_*` functions, 5 `ALTER TABLE ... ADD COLUMN`, 1 `LIKE` over 50 bytes                | 25 scripts                                                                | local, 2026-11-30 | `measured` |

The five rewrites are in the archived `scripts/joomla/bake/rewrites.ts`, each with the number of places it must change and what it changes in the schema. Two make a key cover a whole column where Joomla indexes its first 100 characters; one drops `ON UPDATE CURRENT_TIMESTAMP` from `tag_date`; one turns `DEFAULT FALSE` into `DEFAULT 0`; one replaces the scheduler seed's `DATE_FORMAT(NOW(), ...)` times with times computed from a fixed stamp.

The translator now takes `LOCK TABLES`, `UNLOCK TABLES`, transactions and savepoints. `LOCK TABLES` is held per request. A request is one PHP run, or one chain of runs across an outbound park, and its lock survives that park. A continuation cut is not part of the request's park: a slice that reaches a cut while its request holds a lock or an open transaction is refused by name (`lock-held` or `tx-held`), and a later slice then ends the job failed while a first slice runs the step plain. While another request holds a `WRITE` lock or has a transaction open, this request's statements are refused with error 1205, and a `LOCK TABLES` that conflicts with another request's lock is refused the same way. The lock ends at `UNLOCK TABLES`, at `START TRANSACTION`, when its request ends, or when it is older than `MYSQL_LOCK_LEASE_MS` (60,000 ms by default). `LOCK TABLES` still commits the open transaction, as MySQL requires. Access to a table that was not locked is not refused with 1100, and a write to a `READ` lock is not refused with 1099, because the translator does not yet return the tables a statement touches. A transaction holds its writes in the session and replays them at `COMMIT`; a read after a held write replays them inside a host transaction that is rolled back, so it costs their rows, and a transaction holds at most 100 writes. DDL, `LOCK TABLES` and a second `START TRANSACTION` commit the open one, as MySQL does. `COMMIT AND CHAIN`, `RELEASE` and `WITH CONSISTENT SNAPSHOT` are refused by name.

Not read: the Joomla memory census, the `Image` class against the shim, and the API routes under a real web server. A Joomla request runs in a fresh interpreter, so no state carries from one request to the next; an isolation soak only applies if a retained interpreter is ever added.

## Not Yet Read

- A deployed cached run on a free account, and the render fraction it gives.
- Deployed publish-to-fresh over a full soak.
- WordPress under the memory governor.
- Energy for a WordPress view, and a VPS comparison.
- A WordPress corpus run. One codebase (bedrock) has run locally; the other 13 have not.
- Plugin sets driven through the archived `scripts/wp/plugin-drive.ts`
