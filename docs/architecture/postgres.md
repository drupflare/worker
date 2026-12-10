# PostgreSQL dialect

The PostgreSQL translator runs PostgreSQL statements over the Durable Object's SQLite. It lives in
`src/db/sql/pg/` and is reached through `cfwPgExec` (`src/do/pg-bridge.ts`). No PHP side calls the
bridge yet. The native pgsql driver is a later lane.

## What it runs

Each statement is lexed as PostgreSQL, matched against the class table in `pg-classes.ts`, and
rewritten to SQLite. Every row of the class table is one of five kinds:

- `supported` passes through with string literals re-encoded.
- `translated` is rewritten to the same result.
- `semantics-changed` is rewritten, and the result can differ in the way the row names.
- `expensive` works, but costs rows or CPU out of proportion.
- `refused` returns an error with a SQLSTATE and the class row that refused it.

The class table has 115 rows: 4 supported, 51 translated, 17 semantics-changed, 3 expensive and 40
refused. The 48 rewrite constructs carry 53 cases, and the pairing test in
`tests/node/postgres/pg-translate.spec.ts` checks every row and every case.

An unknown statement is refused. It is never a silent no-op.

## Bound parameters

`cfwPgExec` takes `$n` or `?` placeholders, one form per statement. `bindPlaceholders`
(`pg-placeholders.ts`) rewrites `?` to `$1`, `$2` and so on in order, and checks the count against the
values sent. A mismatch is refused with `08P01` and names both counts. Mixing `?` and `$n` in one
statement is refused.

Only a lone `?` operator token is a placeholder. A run of operator characters such as `??` or `?|` is
one operator to PostgreSQL's lexer, so it passes through unchanged. `?` inside a string, a quoted
identifier or a comment is left alone. The lexer follows PostgreSQL's rule, so `?-1` lexes as the
operator `?-`; write `? - 1` or use `$1`.

`?::vector` and `pg_get_serial_sequence(?, 'id')` both become `$1` forms and run. A `?` written
directly in the translated SQL is never seen by the translator.

## Rounding

PostgreSQL rounds a `double precision` tie to even and a `numeric` tie away from zero. SQLite rounds
both away from zero. A `round()` whose argument is cast to `float8`, `float4`, `real` or `double
precision` is rewritten to the even-tie form (`pg-round-float`). A `round()` whose argument has no
visible type keeps the SQLite result and is marked `pg-round-unknown`, because a float column that
holds a tie will differ. A `numeric` argument is unchanged, since both engines agree.

## Refusals

Refused by name: regular expression operators, JSON operators, `tsvector` and `tsquery`, arrays,
`CREATE EXTENSION` for any extension other than `pg_trgm`, PL/pgSQL, `LISTEN` and `NOTIFY`, `COPY`,
`SERIALIZABLE` isolation, two-phase commit, foreign keys, generated columns, and `DISTINCT ON`.

`CREATE EXTENSION IF NOT EXISTS pg_trgm` is recorded as installed, so Drupal's requirement check
passes. The trigram operators do not exist, so a query that uses them is refused. The record lives in
memory and a restart forgets it.

`CREATE OR REPLACE FUNCTION` is accepted for `rand` and `substring_index`, and `pg_proc` lists both.
Only `rand()` is callable: it is rewritten to the same expression as `random()`. A call to
`substring_index()` fails with `42883`.

`now()` becomes `CURRENT_TIMESTAMP`, which is UTC text with no fraction and no zone. The other date and
time functions are still refused (`date_trunc()`, `to_char()`, typed intervals and the rest). The
translator does not map them to SQLite date functions yet.

## Vectors

A `vector(n)` column is a packed little-endian float32 blob. The dimension is kept in the stored
schema. A value is parsed as text on the way in and printed in the shortest form that reads back to
the same float32 on the way out.

The distance operators `<->` (Euclidean), `<=>` (cosine distance, 1 minus the similarity) and `<#>`
(negative inner product) run in the host. The scan reads candidate rows in chunks of 256 by rowid,
keeps the nearest `offset + limit` rows in a bounded buffer, and then runs the final statement over
those rows. The ids and distances go to SQLite as JSON parameters, so no `IN (?, ?, ...)` list is
built.

Every distance query is an exact scan. `USING hnsw` and `USING ivfflat` are recorded in the catalog
and not built, so their ordering can differ from an approximate index. A scan with no `LIMIT` reads
at most 5,000 rows and refuses past that. The 5,000-row figure is a planning ceiling, not a measured
limit.

## Transactions

Writes inside an open transaction are held and replayed at `COMMIT`. A statement inside a
transaction runs speculatively inside a host transaction that is rolled back, so the reply is
correct without the write being kept. A failed statement puts the transaction in the failed state.
Every later statement answers `25P02` until `ROLLBACK`.

`SAVEPOINT`, `RELEASE` and `ROLLBACK TO` rewind the held writes to the position the savepoint
recorded.

## Catalog

The stored definitions live in the `cfw_pg_schema` table, one JSON row per table. A new session
loads them once per database. Each DDL statement records its new definition in the same host
transaction as the change.

## Not built

An advisory lock on an integer key is held by the request that took it, and the request scope releases
it when the request ends. A key held by another request is refused with `55P03`, where PostgreSQL
would wait. Locks taken outside any request are held by owner 0 until the object is dropped. The
transaction-scoped and `unlock_all` forms are refused. Keys bound as parameters are refused too.
`SET` and `ALTER DATABASE ... SET` apply to the one session this server keeps, not to new sessions. A
`SHOW` in the same session therefore returns the new value, where PostgreSQL returns the old one until
the next connection. Drupal's `checkBinaryOutput` reads `bytea_output` after closing the connection, so
the install check sees the new value either way.

`bytea_output` takes `hex` (the default) or `escape`, and the bridge writes bytea in the format it names.
Any other value is refused with `22023`. `ALTER DATABASE` accepts the name the bridge was configured
with (`installPgBridge(..., { database })`, default `drupflare`); no DSN is wired to it yet.

Standalone
sequences are not objects here. Each serial column owns a sequence, and `nextval` reads and writes
`sqlite_sequence`. `setval` also works, but a sequence created with `CREATE SEQUENCE` is refused.

The differential harness against the pinned PostgreSQL image is not part of the gate. The per-row
tests and the executor tests run on `node:sqlite`. They do not prove the reply matches a real
server.
