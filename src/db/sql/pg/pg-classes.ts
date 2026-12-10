/**
 * How the PostgreSQL translator treats a construct.
 *
 * `supported` passes through with only its string literals re-encoded; `translated` is rewritten
 * to the same result; `semantics-changed` is rewritten and the result can differ in a way the row
 * names; `expensive` works and costs rows or CPU out of proportion; `refused` is a named error.
 */
export type PgClassKind =
	'supported' | 'translated' | 'semantics-changed' | 'expensive' | 'refused';

/** one row of the PostgreSQL statement-class table */
export interface PgClassRow {
	id: string;
	kind: PgClassKind;
	description: string;
	/** required unless the row is supported or translated */
	reason: string;
	/** a PostgreSQL statement that exercises the row, run against the test catalog */
	example: string;
	/** the id of the test case that proves the row */
	test: string;
}

/** a refusal: the class row that names it, the SQLSTATE the client receives, and the message */
export class PgRefusal extends Error {
	constructor(
		readonly id: string,
		message: string,
		readonly sqlstate: string
	) {
		super(message);
	}
}

const rows: PgClassRow[] = [];

function row(
	id: string,
	kind: PgClassKind,
	description: string,
	example: string,
	reason = ''
): void {
	rows.push({ id, kind, description, reason, example, test: `pg-translate: ${id}` });
}

// #region statements

row(
	'pg-select-plain',
	'supported',
	'SELECT with WHERE, ORDER BY and LIMIT',
	'SELECT a, b FROM t WHERE b > 1 ORDER BY b LIMIT 5'
);
row(
	'pg-insert-plain',
	'translated',
	'INSERT with a column list and VALUES',
	"INSERT INTO t (a, b) VALUES ('x', 1)"
);
row(
	'pg-update-delete-plain',
	'translated',
	'UPDATE and DELETE with WHERE',
	"UPDATE t SET b = 2 WHERE a = 'x'"
);
row(
	'pg-returning',
	'translated',
	'RETURNING on INSERT, UPDATE or DELETE',
	"INSERT INTO t (a, b) VALUES ('x', 1) RETURNING id"
);
row(
	'pg-on-conflict-do-update',
	'translated',
	'INSERT ... ON CONFLICT DO UPDATE with EXCLUDED',
	"INSERT INTO t (id, a) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET a = EXCLUDED.a"
);
row(
	'pg-on-conflict-do-nothing',
	'translated',
	'INSERT ... ON CONFLICT DO NOTHING',
	"INSERT INTO t (id, a) VALUES (1, 'x') ON CONFLICT (id) DO NOTHING"
);
row(
	'pg-on-conflict-constraint',
	'refused',
	'ON CONFLICT ON CONSTRAINT',
	'INSERT INTO t (id) VALUES (1) ON CONFLICT ON CONSTRAINT t_pkey DO NOTHING',
	'the conflict target is a column list here; a constraint name has no SQLite form'
);
row(
	'pg-delete-using',
	'refused',
	'DELETE ... USING',
	'DELETE FROM t USING u WHERE t.id = u.id',
	'SQLite has no USING clause on DELETE'
);
row(
	'pg-distinct-on',
	'refused',
	'SELECT DISTINCT ON',
	'SELECT DISTINCT ON (a) a, b FROM t',
	'SQLite has no DISTINCT ON; the rows it keeps are not defined the same way'
);
row(
	'pg-for-update',
	'semantics-changed',
	'FOR UPDATE, FOR SHARE and the NO KEY variants',
	'SELECT a FROM t WHERE id = 1 FOR UPDATE',
	'the clause is dropped: row locks do not exist here, and the single writer serialises the statement'
);
row(
	'pg-limit-all',
	'translated',
	'LIMIT ALL',
	'SELECT a FROM t LIMIT ALL',
	'SQLite spells no limit as LIMIT -1'
);
row(
	'pg-offset-without-limit',
	'translated',
	'OFFSET with no LIMIT',
	'SELECT a FROM t OFFSET 2',
	'SQLite needs a LIMIT before an OFFSET, so LIMIT -1 is added'
);
row(
	'pg-nulls-ordering',
	'translated',
	'ORDER BY with the default NULLS placement',
	'SELECT a FROM t ORDER BY a',
	'PostgreSQL sorts NULL last in ascending order and first in descending; SQLite does the reverse, so NULLS is written out'
);
row(
	'pg-placeholder-dollar',
	'translated',
	'$n parameters',
	'SELECT a FROM t WHERE b = $1',
	'numbered parameters are bound by position in SQLite'
);
row(
	'pg-select-into',
	'refused',
	'SELECT INTO',
	'SELECT a INTO u2 FROM t',
	'it creates a table; use CREATE TABLE'
);
row(
	'pg-cast',
	'translated',
	'expr::type casts to integer, real, numeric and text types',
	'SELECT b::text FROM t',
	'the cast is rewritten to CAST; types that are text in SQLite pass through'
);
row(
	'pg-regclass',
	'translated',
	'::regclass on a table name',
	"SELECT 't'::regclass",
	'the name is answered from the catalog'
);
row(
	'pg-cast-unknown-type',
	'refused',
	'a cast to a type the translator does not know',
	"SELECT '1'::money",
	'the type has no SQLite form and no test of its values'
);
row(
	'pg-vector-literal',
	'refused',
	'a vector literal that does not parse or holds NaN or infinity',
	"SELECT '[1,NaN,3]'::vector(3)",
	'pgvector refuses these values on input'
);
row(
	'pg-vector-dims',
	'refused',
	'a vector value with the wrong number of dimensions',
	"INSERT INTO u (e) VALUES ('[1,2]')",
	'the column fixes the dimensions and the value must match them'
);
row(
	'pg-vector-type',
	'translated',
	'vector(n) columns',
	'CREATE TABLE u2 (id bigserial PRIMARY KEY, e vector(3))',
	'stored as a packed float32 blob, with the dimension kept in the catalog'
);
row(
	'pg-vector-index',
	'semantics-changed',
	'CREATE INDEX ... USING hnsw or ivfflat',
	'CREATE INDEX u_e_idx ON u USING hnsw (e vector_l2_ops)',
	'the index is kept in the catalog and not built: every distance query is an exact scan, which can order rows differently from an approximate index'
);
row(
	'pg-distance-l2',
	'expensive',
	'ORDER BY vector <-> literal LIMIT n',
	"SELECT id FROM u ORDER BY e <-> '[1,2,3]' LIMIT 5",
	'the distance is computed in the host over every candidate row, in chunks of 256'
);
row(
	'pg-distance-cosine',
	'expensive',
	'ORDER BY vector <=> literal LIMIT n',
	"SELECT id FROM u ORDER BY e <=> '[1,2,3]' LIMIT 5",
	'an exact scan in the host; the distance is 1 minus the cosine similarity'
);
row(
	'pg-distance-ip',
	'expensive',
	'ORDER BY vector <#> literal LIMIT n',
	"SELECT id FROM u ORDER BY e <#> '[1,2,3]' LIMIT 5",
	'an exact scan in the host; the distance is the negative inner product'
);
row(
	'pg-distance-shape',
	'refused',
	'a distance operator that is not over a vector column and a literal',
	"SELECT id FROM t ORDER BY a <-> '[1,2,3]' LIMIT 5",
	'the host scan needs one vector column and one query vector'
);
row(
	'pg-array',
	'refused',
	'arrays, array functions and the array operator',
	'SELECT array_agg(a) FROM t',
	'arrays have no SQLite form; no corpus caller needs them yet'
);
row(
	'pg-fulltext',
	'refused',
	'tsvector, tsquery and the full-text functions',
	"SELECT a FROM t WHERE to_tsvector(a) @@ to_tsquery('x')",
	'no full-text search in the translator; the Drupal pgsql tree does not use it'
);
row(
	'pg-datetime',
	'refused',
	'date and time functions and typed literals',
	"SELECT date_trunc('day', now())",
	'the functions differ from SQLite date functions; the translator refuses them rather than guess'
);
row(
	'pg-catalog-unsupported',
	'refused',
	'pg_catalog functions and relations the translator does not answer',
	'SELECT obj_description(1)',
	'the catalog answer would be a guess'
);
row(
	'pg-regex-operator',
	'refused',
	'regular expression operators ~, ~*, !~ and !~*',
	"SELECT a FROM t WHERE a ~ 'x'",
	'SQLite has no regexp operator in this build'
);
row(
	'pg-json-operator',
	'refused',
	'JSON operators such as ->>, @> and ?',
	"SELECT a FROM t WHERE a ->> 'k' = 'x'",
	'JSON is stored as text here; the operators have no SQLite form'
);
row(
	'pg-ilike',
	'semantics-changed',
	'ILIKE',
	"SELECT a FROM t WHERE a ILIKE 'x%'",
	'rewritten to LIKE, which folds ASCII only; non-ASCII letters do not fold as PostgreSQL folds them'
);
row(
	'pg-not-ilike',
	'semantics-changed',
	'NOT ILIKE',
	"SELECT a FROM t WHERE a NOT ILIKE 'x%'",
	'rewritten to NOT LIKE, with the same ASCII-only folding as ILIKE'
);
row(
	'pg-like-escape',
	'translated',
	'LIKE with a backslash escape',
	"SELECT a FROM t WHERE a LIKE 'x\\%'",
	'the escape character is set to backslash, as PostgreSQL does by default'
);
row(
	'pg-like-case',
	'semantics-changed',
	'LIKE, which is case-sensitive in PostgreSQL',
	"SELECT a FROM t WHERE a LIKE 'X%'",
	'SQLite LIKE folds ASCII case, so a case-sensitive match can return more rows'
);
row(
	'pg-greatest-least',
	'semantics-changed',
	'GREATEST and LEAST',
	"SELECT GREATEST(a, 'x') FROM t",
	'rewritten to max() over NULL-coalesced arguments, because SQLite returns NULL when any argument is NULL; SQLite orders mixed types by storage class, which PostgreSQL does not'
);
row(
	'pg-session-functions',
	'translated',
	'current_schema(), current_database(), current_user and version()',
	'SELECT current_schema()',
	'answered as constants from the session'
);
row(
	'pg-string-forms',
	'translated',
	'substring FROM and FOR, position and similar string forms',
	'SELECT substring(a FROM 2 FOR 3) FROM t',
	'rewritten to the SQLite functions with the same arguments'
);
row(
	'pg-random',
	'semantics-changed',
	'random()',
	'SELECT random()',
	'scaled from the SQLite 64-bit integer, so the range matches and the values are not the same'
);
row(
	'pg-is-distinct-from',
	'translated',
	'IS DISTINCT FROM and IS NOT DISTINCT FROM',
	'SELECT a FROM t WHERE a IS DISTINCT FROM b',
	'the SQLite null-safe comparison'
);
row(
	'pg-collate',
	'semantics-changed',
	'COLLATE on an expression',
	'SELECT a FROM t ORDER BY a COLLATE "C"',
	'rewritten to BINARY, which orders the same as C for ASCII; other collations are refused'
);
row(
	'pg-pg-get-serial-sequence',
	'translated',
	'pg_get_serial_sequence()',
	"SELECT pg_get_serial_sequence('t', 'id')",
	'answered from the stored serial columns'
);
row(
	'pg-format-type',
	'translated',
	'format_type()',
	'SELECT format_type(23, NULL)',
	'answered from the type table'
);
row(
	'pg-sequence-function',
	'translated',
	'nextval, currval, lastval and setval',
	"SELECT nextval('t_id_seq')",
	'answered from the sequence table the translator keeps, with the session values'
);
row(
	'pg-pg-proc-read',
	'translated',
	'reads of pg_proc, which lists the host functions',
	"SELECT count(*) FROM pg_proc WHERE proname = 'rand'",
	'answered from the host function registry: rand and substring_index, and nothing else'
);
row(
	'pg-host-function',
	'translated',
	'CREATE OR REPLACE FUNCTION for a name the host registers',
	'CREATE OR REPLACE FUNCTION "rand"() RETURNS double precision AS $$ SELECT random() $$ LANGUAGE sql',
	'the host already answers for the name, so the statement is accepted and its body is not run'
);
row(
	'pg-create-extension-trgm',
	'translated',
	'CREATE EXTENSION IF NOT EXISTS pg_trgm',
	'CREATE EXTENSION IF NOT EXISTS pg_trgm',
	'recorded as installed so the requirement check passes; the trigram operators do not exist, so their use is refused by the host'
);
row(
	'pg-alter-database',
	'translated',
	'ALTER DATABASE ... SET for a setting the server knows',
	'ALTER DATABASE "drupflare" SET bytea_output = \'escape\'',
	'applied to the one session this server keeps; PostgreSQL applies it to new sessions'
);
row(
	'pg-set-idle-timeout',
	'translated',
	'SET idle_session_timeout',
	'SET SESSION idle_session_timeout = 0',
	'stored so SHOW answers it; the timeout is not enforced'
);
row(
	'pg-on-conflict-row-set',
	'translated',
	'ON CONFLICT DO UPDATE SET (a, b) = (EXCLUDED.a, EXCLUDED.b)',
	"INSERT INTO t (id, a, b) VALUES (1, 'x', 2) ON CONFLICT (id) DO UPDATE SET (a, b) = (EXCLUDED.a, EXCLUDED.b)",
	'expanded to one assignment per column, which SQLite takes'
);
row(
	'pg-json-typeof',
	'translated',
	'json_typeof of a literal JSON text',
	"SELECT json_typeof('1')",
	'answered in the host from the literal; JSON is stored as text, so a column argument is refused'
);
row(
	'pg-setseed',
	'semantics-changed',
	'setseed()',
	'SELECT setseed(0.5)',
	'accepted and not applied: SQLite random() cannot be seeded, so an order that depends on the seed differs'
);
row(
	'pg-lower',
	'semantics-changed',
	'lower()',
	'SELECT lower(a) FROM t',
	'SQLite folds ASCII letters only, where PostgreSQL folds the letters of the database encoding'
);
row(
	'pg-length',
	'supported',
	'length()',
	'SELECT length(a) FROM t',
	'counts characters on text in both engines'
);
row(
	'pg-coalesce',
	'supported',
	'coalesce()',
	"SELECT coalesce(a, 'x') FROM t",
	'the same function with the same argument order'
);
row(
	'pg-substr',
	'supported',
	'substr() with a start and a length',
	'SELECT substr(a, 1, 2) FROM t',
	'the same function in both engines'
);
row(
	'pg-log',
	'semantics-changed',
	'log() with one or two arguments',
	'SELECT floor(log(10, 1000)) FROM t',
	'computed in double precision where PostgreSQL computes numeric; base 10 becomes log10, which is exact for powers of ten, and log(10, x) is not'
);
row(
	'pg-round-float',
	'translated',
	'round() of a value cast to float8, float4, real or double precision',
	'SELECT round(a::float8) FROM t',
	'PostgreSQL rounds a ties to even here; the rewrite does the same in SQLite'
);
row(
	'pg-round-unknown',
	'semantics-changed',
	'round() of a value whose type the translator cannot see',
	'SELECT round(a) FROM t',
	'PostgreSQL rounds a double precision tie to even and a numeric tie away from zero; SQLite rounds away from zero for both, so a float column that holds a tie differs'
);
row(
	'pg-now',
	'semantics-changed',
	'now()',
	'SELECT now() FROM t',
	'CURRENT_TIMESTAMP: UTC text with no fraction and no zone, where now() is a timestamptz at the start of the transaction'
);
row(
	'pg-information-schema-tables',
	'translated',
	'information_schema.tables and schemata',
	'SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()',
	'answered from the stored schema'
);
row(
	'pg-information-schema-columns',
	'translated',
	'information_schema.columns',
	"SELECT column_name FROM information_schema.columns WHERE table_name = 't'",
	'answered from the stored schema'
);
row(
	'pg-pg-tables',
	'translated',
	'pg_tables',
	'SELECT tablename FROM pg_tables',
	'answered from the stored schema'
);
row(
	'pg-pg-indexes',
	'translated',
	'pg_indexes',
	'SELECT indexname FROM pg_indexes',
	'answered from the stored schema'
);
row(
	'pg-pg-attribute',
	'translated',
	'pg_class, pg_namespace, pg_attribute and pg_attrdef',
	'SELECT c.relname FROM pg_class c',
	'answered from the stored schema'
);
row(
	'pg-pg-extension',
	'translated',
	'pg_extension and pg_available_extensions',
	'SELECT installed_version FROM pg_available_extensions WHERE name = $1',
	'no extension is installed, so the answer is empty'
);
row(
	'pg-create-table',
	'translated',
	'CREATE TABLE with column types, defaults and keys',
	"CREATE TABLE n (id integer PRIMARY KEY, a text NOT NULL DEFAULT 'x')"
);
row(
	'pg-create-table-if-not-exists',
	'translated',
	'CREATE TABLE IF NOT EXISTS',
	'CREATE TABLE IF NOT EXISTS n2 (id integer PRIMARY KEY)'
);
row(
	'pg-create-table-as',
	'refused',
	'CREATE TABLE ... AS SELECT',
	'CREATE TABLE n3 AS SELECT a FROM t',
	'the column types of a select are not read here'
);
row(
	'pg-temp-table',
	'refused',
	'CREATE TEMP or TEMPORARY or UNLOGGED TABLE',
	'CREATE TEMP TABLE n4 (id integer)',
	'a session-scoped table has no place in the catalog'
);
row(
	'pg-create-table-option',
	'refused',
	'a table option such as WITH or INHERITS',
	'CREATE TABLE n5 (id integer) WITH (fillfactor = 70)',
	'the option has no SQLite form'
);
row(
	'pg-foreign-key',
	'refused',
	'REFERENCES and FOREIGN KEY',
	'CREATE TABLE n6 (id integer, t_id integer REFERENCES t (id))',
	'foreign keys are not enforced by this platform path; the constraint would be a silent no-op'
);
row(
	'pg-generated-column',
	'refused',
	'GENERATED columns',
	'CREATE TABLE n7 (id integer, g integer GENERATED ALWAYS AS (id) STORED)',
	'no generated-column support in the catalog'
);
row(
	'pg-too-many-columns',
	'refused',
	'a table of more columns than the platform takes',
	`CREATE TABLE wide (${Array.from({ length: 101 }, (_, i) => `c${i} integer`).join(', ')})`,
	'the platform takes 100 columns per table'
);
row(
	'pg-serial',
	'translated',
	'serial and bigserial columns',
	'CREATE TABLE s (id serial PRIMARY KEY)',
	'INTEGER PRIMARY KEY AUTOINCREMENT, with the sequence recorded in the catalog'
);
row(
	'pg-serial-key',
	'refused',
	'a serial column that is not the whole primary key',
	'CREATE TABLE s2 (id serial, a integer, PRIMARY KEY (a, id))',
	'AUTOINCREMENT applies only to a single-column INTEGER PRIMARY KEY'
);
row(
	'pg-boolean',
	'translated',
	'boolean columns',
	'CREATE TABLE b (id bigserial PRIMARY KEY, f boolean)',
	'stored as INTEGER 0 or 1 and rendered as t or f'
);
row(
	'pg-create-index',
	'translated',
	'CREATE INDEX and CREATE UNIQUE INDEX on btree keys',
	'CREATE INDEX t_b_idx ON t (b)'
);
row(
	'pg-index-concurrently',
	'refused',
	'CREATE INDEX CONCURRENTLY',
	'CREATE INDEX CONCURRENTLY ON t (a)',
	'the non-blocking build has no meaning in a single writer'
);
row(
	'pg-index-method',
	'refused',
	'an index method other than btree, hnsw or ivfflat',
	'CREATE INDEX t_g_idx ON t USING gin (a)',
	'no SQLite form for the method'
);
row(
	'pg-index-nulls',
	'refused',
	'NULLS FIRST or NULLS LAST in an index key',
	'CREATE INDEX t_n_idx ON t (a NULLS FIRST)',
	'SQLite index keys have no NULLS clause'
);
row(
	'pg-drop-table',
	'translated',
	'DROP TABLE',
	'DROP TABLE d',
	'the table and its schema row are removed'
);
row(
	'pg-drop-cascade',
	'semantics-changed',
	'DROP TABLE ... CASCADE',
	'DROP TABLE d CASCADE',
	'dependent objects are not tracked; only the table and its schema row go'
);
row(
	'pg-drop-index',
	'translated',
	'DROP INDEX',
	'DROP INDEX t_a_idx',
	'the index is removed from the schema row too'
);
row('pg-truncate', 'translated', 'TRUNCATE', 'TRUNCATE t');
row(
	'pg-truncate-restart-identity',
	'translated',
	'TRUNCATE ... RESTART IDENTITY',
	'TRUNCATE t RESTART IDENTITY',
	'the sequence row is removed so the next value starts again'
);
row(
	'pg-comment-on',
	'translated',
	'COMMENT ON TABLE and COMMENT ON COLUMN',
	"COMMENT ON TABLE t IS 'the table'",
	'the comment is kept in the schema row'
);
row(
	'pg-alter-add-column',
	'translated',
	'ALTER TABLE ... ADD COLUMN',
	'ALTER TABLE t ADD COLUMN z2 integer'
);
row(
	'pg-alter-add-column-if-not-exists',
	'translated',
	'ALTER TABLE ... ADD COLUMN IF NOT EXISTS',
	'ALTER TABLE t ADD COLUMN IF NOT EXISTS z2 integer'
);
row(
	'pg-alter-drop-column',
	'translated',
	'ALTER TABLE ... DROP COLUMN',
	'ALTER TABLE t DROP COLUMN z'
);
row(
	'pg-alter-rename',
	'translated',
	'ALTER TABLE ... RENAME',
	'ALTER TABLE t RENAME COLUMN a TO a2'
);
row(
	'pg-alter-constraint',
	'refused',
	'ALTER TABLE ... ADD or DROP CONSTRAINT',
	'ALTER TABLE t ADD CONSTRAINT t_b_check CHECK (b > 0)',
	'SQLite cannot add a constraint to an existing table'
);
row(
	'pg-alter-column',
	'refused',
	'ALTER TABLE ... ALTER COLUMN',
	'ALTER TABLE t ALTER COLUMN a TYPE text',
	'SQLite cannot change a column in place'
);
row(
	'pg-alter-index',
	'refused',
	'ALTER INDEX',
	'ALTER INDEX t_a_idx RENAME TO t_a2_idx',
	'no SQLite form'
);
row(
	'pg-create-extension',
	'refused',
	'CREATE EXTENSION for an extension other than pg_trgm',
	'CREATE EXTENSION IF NOT EXISTS hstore',
	'no extension loads here; only pg_trgm is recorded, and it adds no operators'
);
row(
	'pg-create-function',
	'refused',
	'CREATE FUNCTION and CREATE OR REPLACE FUNCTION',
	"CREATE OR REPLACE FUNCTION f() RETURNS int AS 'SELECT 1' LANGUAGE sql",
	'no user functions'
);
row(
	'pg-create-sequence',
	'refused',
	'CREATE SEQUENCE, ALTER SEQUENCE and DROP SEQUENCE',
	'CREATE SEQUENCE s1',
	'sequences are kept per serial column, not as objects'
);
row(
	'pg-do-block',
	'refused',
	'DO blocks and CALL',
	'DO $$ BEGIN PERFORM 1; END $$',
	'PL/pgSQL is not supported'
);
row(
	'pg-listen-notify',
	'refused',
	'LISTEN, UNLISTEN and NOTIFY',
	'LISTEN chan',
	'no asynchronous notifications on this path'
);
row('pg-copy', 'refused', 'COPY', 'COPY t FROM STDIN', 'the bulk protocol is not supported');
row(
	'pg-lock-table',
	'refused',
	'LOCK TABLE',
	'LOCK TABLE t IN EXCLUSIVE MODE',
	'table locks are the LOCK TABLES lane; this statement is not that lane'
);
row(
	'pg-advisory-lock',
	'semantics-changed',
	'pg_advisory_lock, pg_advisory_unlock and pg_try_advisory_lock on an integer key',
	'SELECT pg_advisory_lock(1)',
	'a host lock held by the request that took it, released when that request ends; a key held by another request is refused with 55P03 where PostgreSQL would wait'
);
row(
	'pg-transaction',
	'translated',
	'BEGIN, START TRANSACTION, COMMIT and ROLLBACK',
	'BEGIN',
	'the writes are held and applied at COMMIT'
);
row(
	'pg-savepoint',
	'semantics-changed',
	'SAVEPOINT, RELEASE and ROLLBACK TO',
	'SAVEPOINT s1',
	'the held-write model rewinds to the position the savepoint recorded'
);
row(
	'pg-aborted-transaction',
	'semantics-changed',
	'a statement after an error inside a transaction',
	'SELECT 1',
	'every statement answers 25P02 until ROLLBACK, as PostgreSQL does'
);
row(
	'pg-serializable',
	'refused',
	'SERIALIZABLE isolation',
	'BEGIN ISOLATION LEVEL SERIALIZABLE',
	'the serializable isolation does not exist on this path'
);
row(
	'pg-prepared-transaction',
	'refused',
	'PREPARE TRANSACTION, COMMIT PREPARED and ROLLBACK PREPARED',
	"COMMIT PREPARED 'x'",
	'two-phase commit is not supported'
);
row(
	'pg-set-option',
	'translated',
	'SET of a session setting',
	'SET search_path TO public',
	'the setting is kept for the session'
);
row('pg-set-names', 'translated', 'SET NAMES', "SET NAMES 'UTF8'", 'only UTF8 is accepted');
row(
	'pg-show',
	'translated',
	'SHOW of a session setting',
	'SHOW server_version',
	'answered from the session'
);
row(
	'pg-unknown-guc',
	'refused',
	'a setting the server does not know',
	'SET no_such_setting TO 1',
	'an unknown name is an error, as PostgreSQL reports it'
);
row(
	'pg-statement-too-large',
	'refused',
	'a statement over the platform statement limit',
	`SELECT '${'x'.repeat(99_000)}'`,
	'the statement is longer than the limit the platform takes'
);
row(
	'pg-multi-statement',
	'refused',
	'more than one statement in one call',
	'SELECT 1; SELECT 2',
	'the protocol sends one statement at a time'
);
row(
	'pg-unknown-statement',
	'refused',
	'a statement the translator does not know',
	'FROBNICATE t',
	'an unknown statement is never a silent no-op'
);

// #endregion

const byId = new Map(rows.map((r) => [r.id, r]));

/** the statement-class table, in the order the rows were written */
export const PG_CLASS_ROWS: readonly PgClassRow[] = rows;

/** the row with this id, or undefined */
export function pgClassRow(id: string): PgClassRow | undefined {
	return byId.get(id);
}
