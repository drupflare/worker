# Joomla

`CMS=joomla` runs Joomla 6.2.0 in a Durable Object. It is off by default. Every figure below is one local run unless it says otherwise.

## Database Driver

Joomla's `mysqli` class is replaced, with no change to Joomla's files, by `Joomla\Database\Cfw\CfwDriver` from the `drupflare` sibling. `autoload.php` adds a PSR-4 root and a class map entry to Composer's own loader, because Composer registers its loader with prepend and a second prepended loader lost to it. The driver talks to the same bridge and translator as WordPress. The statement classes are in `docs/architecture/wordpress.md`.

## Traffic

The archived `scripts/joomla/traffic.ts` drove `/administrator/` over `php -S` (log in, save two categories, save and edit an article, reorder, rebuild, trash, save workflow stage positions) and records each statement. The recording is `tests/fixtures/joomla/admin-traffic.json.gz`: 2,300 statements, replayed through the translator with each outcome pinned in `tests/node/joomla.spec.ts`.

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

The bake disables the Smart Search content plugin, `plg_content_finder` (archived `scripts/joomla/bake/unsupported.ts`). The shipped database carries it with `enabled` 0 (`assets/joomla/sql/0008.json`), so a save does not run Smart Search. The stock row's failed article edit has no known cause; see `entity crud` in `docs/compatibility.json`.

Smart Search still sends `SOUNDEX()` from its indexer (`administrator/components/com_finder/src/Indexer/Indexer.php:531`) and from the front-end similar-term lookup (`Query.php:1321`). SQLite has no phonetic code, so the translator answers `SOUNDEX(x)` with NULL. The lookup then finds no similar terms. The indexer's insert fails with `Column 'soundex' cannot be null` (errno 1048), because the column is `NOT NULL` in `install.mysql.sql`. No phonetic code is written. `SHOW VARIABLES LIKE 'max_heap_table_size'` stays refused.

The 13 refused statements in the core update scripts are 7 `JSON_*` statements, 5 `ALTER TABLE ... ADD COLUMN` and 1 `LIKE` over 50 bytes. `JSON_SEARCH` and `JSON_ARRAY_APPEND` have no SQLite form. `ADD COLUMN` needs a rewrite of the stored MySQL definition and cannot honor `AFTER`. A deployed site does not run these scripts, so they stay refused.

## API

`/api/index.php/v1/*` answered 404 because `php -S` reports the `cli-server` interface, and `Uri::base()` treats any interface containing `cli` as a command line: the base path becomes the whole request path. Setting `live_site` fixes it. With a bearer token, `v1/banners`, `v1/content/articles` and `v1/config/application` answer 200 with JSON; without one, 401. The generated `configuration.php` sets `live_site` to the site origin.

## Pack

`bun run build:local -- --cms=joomla` writes the driver pack, the tree pack and the database.

| output                      | size                                                    |
| --------------------------- | ------------------------------------------------------- |
| `assets/joomla/driver.json` | 20 files, 186,060 source bytes                          |
| `assets/joomla/pf/`         | 7,056 files, 8,443,631 bytes plus an 817,477 byte index |
| `assets/joomla/sql/`        | 29 chunks, 1,256 statements, 76 Joomla tables           |

The bake runs Joomla's CLI installer through the translator after the five installer rewrites, in about 4 s. It then moves every datetime in the bake window to 2026-01-01, replaces the password hash with an unusable value, renumbers the random administrator id to 42, clears sessions and fails if the password or the site secret appears in any column. Two bakes produce identical dumps and chunks; the manifest differs only in its `source` path.

## Durable Object

`src/joomla/boot.ts` mounts the tree, mounts the driver under `cfw/`, and writes `configuration.php`. `src/site/php/joomla/request.php` runs one request per interpreter. In `tests/integration/joomla/boot.spec.ts` (workers project, local, n=1), `/` answers 200 with 7,538 bytes and the session cookie, `/administrator/` answers 200 with 11,387 bytes, and the API without a token answers 401. Render time was 782 and 781 ms with the boot included. Live responses carry `private, no-store`. The Joomla serving row refuses to store any page.

The alarm runs Joomla's Scheduler (`src/joomla/cron.ts`). Joomla 6 runs its tasks through the `RunSchedulerWebcron` system plugin, so the object requests `index.php?option=com_ajax&plugin=RunSchedulerWebcron&group=system&format=json&hash=...` through the same request path as a page. The drive runs only after a claim, at most once per `CRON_INTERVAL_MS` (15 minutes by default), and never while a gate phase holds the object. The claim turns on the webcron switch in the `com_scheduler` row of `#__extensions` and writes a fresh 32-character key into its params. The drive reads that key from the row on each firing, so the database holds the only copy and the key stays out of the trace. Scheduler task registration for extensions and mail from cron are outside this drive. The request has not been run against a deployed site.

Joomla's mail goes through PHPMailer's `mail()`. `configuration.php` sets `mailonline` to true and `mailer` to `mail`. `src/site/php/joomla/mail.php` (written to `cfw/mail.php` at boot) declares `PHPMailer\PHPMailer\mail()` in its own namespace, so PHPMailer's unqualified call resolves to it. The shim hands each message to the host's `cfwMail` capability, the same queue Drupal and WordPress use, so the domain check, the outbox and the drain apply unchanged. Text and HTML parts go through; an attachment, a multipart type other than `multipart/alternative`, or a part that does not decode is refused by name and logged on channel `mail`.

`mailfrom` takes the host's fallback sender (`resolveMailTransport` then `senderFor`, the value Drupal and WordPress fall back to). An empty `mailfrom` does not stop Joomla before PHPMailer runs: `MailerFactory` and `MailTemplate` both skip `setFrom` unless the address is valid. `Mail::Send()` checks `function_exists('mail')` before PHPMailer runs, so `mail.php` also declares a global `mail()` where the build has none; a build with its own keeps it. The shipping build's own `mail` is not verified, so a deployed run must show a message reach `cfwMail` before this is called working.

Verified in node: the shim's own cases, and a PHPMailer `send()` through the real `PHPMailer.php` from `joomla-src`, which reaches `cfwMail` with the `to`, `from`, `subject` and `html` the message carried (`tests/node/joomla.spec.ts`, "the Joomla mail shim"). Not run in the shipping interpreter, and no message has left a deployed site.

Outbound HTTP goes through Joomla's curl transport. `HttpFactory` tries curl first and `curl_version()` always answers, so a request does not fall through to the stream or socket transport. Each `curl_*` call reaches `CurlShim`, which parks the request through `ParkFetchHandler`. A refused park falls back to `CachedFetchHandler`, which reads through the host's `cfwFetch`. The pack carries those classes (`JOOMLA_CURL_CLASSES` in `scripts/gen/driver-assets.ts`, and stream-http under `cfw/stream-http`), and `request.php` registers their namespaces. Two gaps. `CURLOPT_PROXYUSERPWD` is not mapped; Joomla sets it only with a proxy on, and `configuration.php` leaves the proxy off. And Joomla's vendor has no `guzzlehttp/guzzle`, so the fallback's connect-failure branch throws a class-not-found error where the host's reason should be. That is loud rather than silent. The fix belongs in the sibling's `CachedFetchHandler` and is not made here. Verified in node: "the Joomla curl transport" in `tests/node/joomla.spec.ts` drives `HttpFactory::getHttp()->get()` through the shim into a stubbed park. Not run in the shipping interpreter.

Joomla writes its language cache and its media-version cache even with `caching` set to 0. Both use `JPATH_CACHE`, which `src/site/php/joomla/request.php` sets to `/tmp/joomla-cache` before Joomla's `defines.php` runs, and `src/joomla/boot.ts` creates that directory. The interpreter serves one request, so these files do not outlive it; this is inferred from that rule and not measured.

A Joomla site has no boot image. `planBootImage` in `src/do/boot/image.ts` plans a plain boot and gives the reason. An image needs a context that keys the Joomla driver and tree, and a rekey that resets `configuration.php`. Neither exists.

An unclaimed Joomla site shows the setup page until `/__firstrun` runs (`src/ops/setup-page.ts`), as Drupal and WordPress do. The baked administrator has an unusable password, so nothing else gets anyone in.

## Exit And The Owner

A request that ends in `exit()`, and Joomla's error page, which clears every output buffer and prints to the output itself, answer from the shared exit reply (`cfw_reply_arm`): the status, headers and cookies PHP had set, and what it printed as the body. The API 401 now carries its JSON error document (`tests/integration/joomla/boot.spec.ts`).

`POST /__firstrun` claims the baked super user: it sets the login, the address and a bcrypt hash made by `password_hash`, which Joomla verifies with `password_verify`. The update is two SQL statements, the user row and the scheduler params, so no Joomla boot is needed. A second claim answers 409, and a password in a query string is refused as for the other CMSs. The owner then signs in through `/administrator/` with a urlencoded form and with a multipart one, follows the 303 and reaches the control panel (`tests/integration/joomla/boot.spec.ts`, local, n=1 each). Joomla keeps its session in `$_SESSION['joomla']` and writes it from a shutdown function, so the request closes the session through Joomla's own `close()` before it replies. The multipart body is read by `cfw_parse_multipart`, the same helper WordPress uses, and Joomla's `File::upload` and `Stream` are pointed at upload-aware functions for a request that carries a file.

### Prerender Lane

Deployed 2026-12-27 on a paid account (run r6). Kept plans answer signed-in views at a client median of 124 ms (n=12, range 78-542), with 1 ms of front CPU. A render took a client median of 1,160 ms (n=6). A lane job takes a median of 2.6 s of CPU and writes no rows. The lane peaked at 209.3 MiB on the platform meter, and the site object at 187.3 MiB. Joomla has no route census yet. Details are in [Prerender Lane Measurements](../configuration/serving/page-cache.md#prerender-lane-measurements).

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

## Uploads

Each Joomla request runs in a fresh interpreter, so a write to the request's disk is gone when the request ends. `src/site/php/joomla/uploads.php` (`CfwJoomlaFiles`, written to `cfw/uploads.php` at boot) copies the parts of the media roots a request names to the file store and the parts it changed back out.

Persisted roots are `images/` and `files/`. Anything else Joomla writes (`tmp_path`, `log_path`, `JPATH_CACHE`) stays on the request's disk and is lost, which is intended: the cache is off and logs are not kept. A new folder with no files does not survive a request, because the store has no folder rows; this is a known gap.

Each uri is `public://<path under the Joomla root>`, so `images/a.jpg` is `public://images/a.jpg`. The front worker serves `/images/` from `public://images/` (`src/site/files.ts`). It serves no `/files/` route, so a file under `files/` is stored but not served to visitors yet.

Cost rules:

- **Restore only what the request names.** Joomla's media manager names its target in the `path` field as `local-images:/<path>` or `local-files:/<path>`. A named file is restored alone. A named folder restores its immediate files and creates its immediate subfolders empty. A request that names no persisted path makes no store call. A path with `..`, an empty segment or another adapter is ignored.
- **Write only what changed.** The request keeps an md5 of each restored or stored file. At the end it walks the two roots on the request's disk, which holds only restored and new files, and writes a file whose md5 differs or is new. It deletes a restored file that is gone. A request with no change makes no write.
- **Count through the normal write path.** Writes go through `cfwFileWrite` and deletes through `cfwFileDelete`, so the rows they cost land on the daily meter like any other write. Restores are reads through `cfwFileRead` and `cfwFileStat`.
- **Never walk the whole tree.** The store is read by name and by a folder listing with a limit, never by a full list of `cfw_file`.

Bounds and named refusals (constants on `CfwJoomlaFiles`):

| bound                      | value            | when it trips                                                                                    |
| -------------------------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| file size                  | 10,485,760 bytes | a changed file over the cap; the multipart parser already refuses an upload over the same figure |
| restored files per request | 200              | a folder with more entries is not restored at all                                                |
| restored bytes per request | 16,777,216       | a file that would pass the cap is not restored                                                   |
| changed files per request  | 50               | writes and deletes past the cap stop, and the rest are named                                     |

The file cap matches the upload cap the multipart parser already applies, and the other three are judgment calls, not measured. A refusal turns the reply into a 500 whose body names each file and the reason. An upload the store cannot keep is answered 503 before Joomla sees it, with the reason that the file store is not installed.

A file offloaded to R2 cannot be read from PHP, so the restore is refused by name and a restore is queued for the next request.

Verified in node: the restore decision, the bounds and the refusals, the write and delete diff, and a round trip through a fake store in which one request's write is read back by the next (`tests/node/joomla.spec.ts`, "the Joomla upload sync"). Not verified: a real upload through the media manager on a deployed site, and the rows and bytes it costs.

## Extensions And Codebases

`config/joomla-extensions.yml` lists 38 extensions: 24 components, 13 plugins and one template, in four tiers (14 light, 14 medium, 2 heavy, 8 negative-control). Helix Ultimate is not listed because GitHub gives no licence and its JED page was not read. Three entries are Joomla 3 only and are kept for the 3.10 lane. Each negative-control entry carries `controlEvidence: inferred`: the trait it is listed for comes from a listing or README, and no code was read. Most `why` lines are expectations of what an extension does, not observations. No extension has been installed or driven. Every digest is `unknown`, so every version is marked `digest unpinned` in `scripts/generated/joomla-extensions.ts`. Nothing in `src/` reads that module; `tests/node/module/config-generated.spec.ts` checks it against the config. `config/joomla-corpus.yml` lists 13 codebases, all `assessment: pending` in the config. The local lane has run the stock row on 2026-12-17 (6 of 10 capabilities; see [compatibility.md](compatibility.md)). Its stock row is Joomla 6.2.0 at commit `d7b2268f9184b67866156afb5446717e0612d169`, the commit that tag 6.2.0 points to.

## Not Built

- An upload through Joomla's media manager on a deployed site. The persistence path is built and tested in node (see Uploads); no upload has been driven and read back on a deployed worker.
- Outbound HTTP on a deployed site. The curl path is built and node-tested (see the outbound paragraph under Durable Object); no Joomla request has been parked and answered on a deployed worker. See the `outbound http` row in `docs/compatibility.json`.
- A fresh container per authenticated request, the memory census on a deployed artifact and the registry pins.
- A request that throws mid-transaction: its open transaction and locks are released when the request ends, which is tested in `tests/integration/shims/mysql-bridge.spec.ts`. A Joomla request has not been driven through a throw from the object.
