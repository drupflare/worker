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

## Exit And The Owner

A request that ends in `exit()`, and Joomla's error page, which clears every output buffer and prints to the output itself, answer from the shared exit reply (`cfw_reply_arm`): the status, headers and cookies PHP had set, and what it printed as the body. The API 401 now carries its JSON error document (`tests/integration/joomla/boot.spec.ts`).

`POST /__firstrun` claims the baked super user: it sets the login, the address and a bcrypt hash made by `password_hash`, which Joomla verifies with `password_verify`. The update is one SQL statement, so no Joomla boot is needed. A second claim answers 409, and a password in a query string is refused as for the other CMSs. The owner then signs in through `/administrator/` with a urlencoded form and with a multipart one, follows the 303 and reaches the control panel (`tests/integration/joomla/boot.spec.ts`, local, n=1 each). Joomla keeps its session in `$_SESSION['joomla']` and writes it from a shutdown function, so the request closes the session through Joomla's own `close()` before it replies. The multipart body is read by `cfw_parse_multipart`, the same helper WordPress uses, and Joomla's `File::upload` and `Stream` are pointed at upload-aware functions for a request that carries a file.

## Not Built

- A file upload through Joomla's own screens (the media manager, the extension installer): the multipart body, the temp file and the `move_uploaded_file()` hook are in place and tested for form fields, and no upload has been driven to its destination.
- A fresh container per authenticated request, the memory census on a deployed artifact and the registry pins.
- A request that throws mid-transaction: its open transaction and locks are released when the request ends, which is tested in `tests/integration/shims/mysql-bridge.spec.ts`. A Joomla request has not been driven through a throw from the object.
