# Joomla

`CMS=joomla` runs Joomla 6.2.0 in a Durable Object. It is off by default. Every figure below is one local run unless it says otherwise.

## Database Driver

Joomla's `mysqli` class is replaced, with no change to Joomla's files, by `Joomla\Database\Cfw\CfwDriver` from the `drupflare` sibling. `autoload.php` adds a PSR-4 root and a class map entry to Composer's own loader, because Composer registers its loader with prepend and a second prepended loader lost to it. The driver talks to the same bridge and translator as WordPress. The statement classes are in `docs/architecture/wordpress.md`.

## Traffic

`scripts/joomla/traffic.ts` drives `/administrator/` over `php -S` (log in, save two categories, save and edit an article, reorder, rebuild, trash, save workflow stage positions) and records each statement. The recording is `tests/fixtures/joomla/admin-traffic.json.gz`: 2,300 statements, replayed through the translator with each outcome pinned in `tests/node/joomla.spec.ts`.

Nested-set writes send `LOCK TABLES`, two `UPDATE` statements, an `INSERT` and `UNLOCK TABLES`. The only `START TRANSACTION` and `COMMIT` in these flows come from the workflow graph. `ROLLBACK` and `SAVEPOINT` never appeared.

Decision: `LOCK TABLES` is not a no-op. Each request holds the locks it takes, and a conflicting request is refused with error 1205 rather than allowed to interleave. Joomla's nested-set writes take `WRITE` locks inside one request, so they are not affected unless a request parks inside one. The rules are in [wordpress.md](wordpress.md).

The traffic found five translator gaps, now fixed:

| class              | what broke                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `insert-auto-zero` | an `id` of 0 was stored as 0. The second category insert failed on the key and the tree rebuild recursed through 14,000 statements |
| `fn-concat-ws`     | refused                                                                                                                            |
| `fn-char-length`   | refused                                                                                                                            |
| `fn-window`        | `ROW_NUMBER() OVER` in the ordering renumber was refused                                                                           |
| `fn-round`         | refused, in Smart Search indexing                                                                                                  |
| `truncate`         | refused; it now deletes the rows and resets `sqlite_sequence`                                                                      |

## Left Refused

Smart Search indexes on every save. It sends `SOUNDEX()`, which SQLite does not have, and `SHOW VARIABLES LIKE 'max_heap_table_size'`, which Joomla catches. A listener exception makes `save()` return false after the row is written: the article exists with no workflow association and the list cannot show it. The bake disables `plg_content_finder` (`scripts/joomla/bake/unsupported.ts`). Smart Search does not index on save.

The 13 refused statements in the core update scripts are 7 `JSON_*` statements, 5 `ALTER TABLE ... ADD COLUMN` and 1 `LIKE` over 50 bytes. `JSON_SEARCH` and `JSON_ARRAY_APPEND` have no SQLite form. `ADD COLUMN` needs a rewrite of the stored MySQL definition and cannot honor `AFTER`. A deployed site does not run these scripts, so they stay refused.

## API

`/api/index.php/v1/*` answered 404 because `php -S` reports the `cli-server` interface, and `Uri::base()` treats any interface containing `cli` as a command line: the base path becomes the whole request path. Setting `live_site` fixes it. With a bearer token, `v1/banners`, `v1/content/articles` and `v1/config/application` answer 200 with JSON; without one, 401. The generated `configuration.php` sets `live_site` to the site origin.

## Pack

`bun run assets:joomla` writes the driver pack and bakes the database. `bun scripts/pack/joomla.ts` writes the tree pack.

| output                      | size                                                    |
| --------------------------- | ------------------------------------------------------- |
| `assets/joomla/driver.json` | 12 files, 114,001 bytes                                 |
| `assets/joomla/pf/`         | 7,056 files, 8,443,631 bytes plus an 817,477 byte index |
| `assets/joomla/sql/`        | 29 chunks, 1,256 statements, 76 Joomla tables           |

The bake runs Joomla's CLI installer through the translator after the five installer rewrites, in about 4 s. It then moves every datetime in the bake window to 2026-01-01, replaces the password hash with an unusable value, renumbers the random administrator id to 42, clears sessions and fails if the password or the site secret appears in any column. Two bakes produce identical dumps and chunks; the manifest differs only in its `source` path.

## Durable Object

`src/joomla/boot.ts` mounts the tree, mounts the driver under `cfw/`, and writes `configuration.php`. `src/site/php/joomla/request.php` runs one request per interpreter. In `tests/integration/joomla/boot.spec.ts` (workers project, local, n=1), `/` answers 200 with 7,538 bytes and the session cookie, `/administrator/` answers 200 with 11,387 bytes, and the API without a token answers 401. Render time was 782 and 781 ms with the boot included. Live responses carry `private, no-store`. The Joomla serving row refuses to store any page.

The alarm runs Joomla's Scheduler (`src/joomla/cron.ts`). Joomla 6 runs its tasks through the `RunSchedulerWebcron` system plugin, so the object requests `index.php?option=com_ajax&plugin=RunSchedulerWebcron&group=system&format=json&hash=...` through the same request path as a page. The drive runs only after a claim, at most once per `CRON_INTERVAL_MS` (15 minutes by default), and never while a gate phase holds the object. The claim turns on the webcron switch in the `com_scheduler` row of `#__extensions` and writes a fresh 32-character key into its params. The drive reads that key from the row on each firing, so the database holds the only copy and the key stays out of the trace. Scheduler task registration for extensions and mail from cron are outside this drive. The request has not been run against a deployed site.

Joomla's mail is off. `configuration.php` sets `mailonline` to false, so `Mail::Send()` throws `MailDisabledException` before any transport runs. Joomla has no transport in this worker for `smtp` or `mail()`, so `mailer` stays `mail` and nothing is sent. `tests/node/joomla.spec.ts` pins the values.

Joomla writes its language cache and its media-version cache even with `caching` set to 0. Both use `JPATH_CACHE`, which `src/site/php/joomla/request.php` sets to `/tmp/joomla-cache` before Joomla's `defines.php` runs, and `src/joomla/boot.ts` creates that directory. The interpreter serves one request, so these files do not outlive it; this is inferred from that rule and not measured.

A Joomla site has no boot image. `planBootImage` in `src/do/boot/image.ts` plans a plain boot and gives the reason. An image needs a context that keys the Joomla driver and tree, and a rekey that resets `configuration.php`. Neither exists.

An unclaimed Joomla site shows the setup page until `/__firstrun` runs (`src/ops/setup-page.ts`), as Drupal and WordPress do. The baked administrator has an unusable password, so nothing else gets anyone in.

## Exit And The Owner

A request that ends in `exit()`, and Joomla's error page, which clears every output buffer and prints to the output itself, answer from the shared exit reply (`cfw_reply_arm`): the status, headers and cookies PHP had set, and what it printed as the body. The API 401 now carries its JSON error document (`tests/integration/joomla/boot.spec.ts`).

`POST /__firstrun` claims the baked super user: it sets the login, the address and a bcrypt hash made by `password_hash`, which Joomla verifies with `password_verify`. The update is two SQL statements, the user row and the scheduler params, so no Joomla boot is needed. A second claim answers 409, and a password in a query string is refused as for the other CMSs. The owner then signs in through `/administrator/` with a urlencoded form and with a multipart one, follows the 303 and reaches the control panel (`tests/integration/joomla/boot.spec.ts`, local, n=1 each). Joomla keeps its session in `$_SESSION['joomla']` and writes it from a shutdown function, so the request closes the session through Joomla's own `close()` before it replies. The multipart body is read by `cfw_parse_multipart`, the same helper WordPress uses, and Joomla's `File::upload` and `Stream` are pointed at upload-aware functions for a request that carries a file.

## Page Cache

The Joomla store is off. `JOOMLA_SERVING` in `src/joomla/store-rule.ts` judges each response and names the reason it refuses. Its `readable` is false, so no page is stored or replayed.

Joomla sends `no-store` on every response unless code calls `allowCache(true)`. The default is `cacheable = false` (`joomla-src/libraries/vendor/joomla/application/src/AbstractWebApplication.php:93` and `:334`). A guest response also sets a session cookie. The front page and the administrator login both showed this on the local run of 2026-11-30 (the Joomla rows of the measurement table in [wordpress.md](wordpress.md)). The session name is the md5 of the application name (`joomla-src/libraries/src/Session/Session.php:47`).

I found no setting in the shipped source that stops a guest session. The session starts on the first read or write (`joomla-src/libraries/vendor/joomla/session/src/Session.php:290`), and the native storage calls `session_start()` (`joomla-src/libraries/vendor/joomla/session/src/Storage/NativeStorage.php:452`). Until a setting is shown to stop it, the judge refuses every response that sets a cookie.

The judge refuses, in this order:

- a method other than GET, or a status other than 200
- a path with a query string, or under `/administrator` or `/api`
- a request with a cookie or an `Authorization` header
- a response that sets a cookie, or whose `Cache-Control` says `no-store`, `no-cache` or `private`
- a body the caller did not pass, a body with a form token (a hidden input named by 32 hex digits), or HTML that does not end in `</html>`

This tree has no Joomla tag source. `needsTags` therefore refuses every page that arrives untagged (`src/do/fill.ts`). Nothing in the serve route calls `bumpGeneration()` (`src/do/invalidate.ts`), so a Joomla write does not purge what the store holds. Both gaps must close before `readable` changes: a tag source or a wholesale purge on write, and a guest response that is cookie-free and cacheable.

The rules are tested in `tests/node/joomla.spec.ts` under "the Joomla page store".

## Extensions And Codebases

`config/joomla-extensions.yml` lists 38 extensions: 24 components, 13 plugins and one template, in four tiers (14 light, 14 medium, 2 heavy, 8 negative-control). Helix Ultimate is not listed because GitHub gives no licence and its JED page was not read. Three entries are Joomla 3 only and are kept for the 3.10 lane. Each negative-control entry carries `controlEvidence: inferred`: the trait it is listed for comes from a listing or README, and no code was read. Most `why` lines are expectations of what an extension does, not observations. No extension has been installed or driven. Every digest is `unknown`, so every version is marked `digest unpinned` in `scripts/generated/joomla-extensions.ts`. Nothing in `src/` reads that module; `tests/node/module/config-generated.spec.ts` checks it against the config. `config/joomla-corpus.yml` lists 13 codebases, all `assessment: pending` in the config. The local lane has run the stock row on 2026-12-17 (6 of 10 capabilities; see [compatibility.md](compatibility.md)). Its stock row is Joomla 6.2.0 at commit `d7b2268f9184b67866156afb5446717e0612d169`, the commit that tag 6.2.0 points to.

## Not Built

- A file upload through Joomla's own screens (the media manager, the extension installer): the multipart body, the temp file and the `move_uploaded_file()` hook are in place and tested for form fields, and no upload has been driven to its destination.
- A fresh container per authenticated request, the memory census on a deployed artifact and the registry pins.
- A request that throws mid-transaction: its open transaction and locks are released when the request ends, which is tested in `tests/integration/shims/mysql-bridge.spec.ts`. A Joomla request has not been driven through a throw from the object.
