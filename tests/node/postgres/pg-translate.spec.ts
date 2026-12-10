import { describe, expect, it, vi } from 'vitest';

import { memoryDatabase } from '../../../scripts/measure/sql-translate/run';
import { PG_CLASS_ROWS } from '../../../src/db/sql/pg/pg-classes';
import { ALL_CONSTRUCTS } from '../../../src/db/sql/pg/pg-constructs';
import { bindPlaceholders } from '../../../src/db/sql/pg/pg-placeholders';
import { executePg, type PgReply } from '../../../src/db/sql/pg/pg-run';
import { createPgState, type PgPlan, type PgState } from '../../../src/db/sql/pg/pg-state';
import { translatePg } from '../../../src/db/sql/pg/pg-translate';
import { distance, parseVector } from '../../../src/db/sql/pg/pg-vector';
import { installPgBridge } from '../../../src/do/pg-bridge';
import { inRequest } from '../../../src/ops/run-scope';

// the real bindingOf pulls the Durable Object SQLite engine, which the node lane cannot load; its
// own spec covers it, so this stands in with the same contract for primitives and refusals
vi.mock('../../../src/do/mysql-bridge', () => ({
	bindingOf: (value: unknown) => {
		if (value === null || typeof value === 'string' || typeof value === 'number') return value;
		if (typeof value === 'boolean') return value ? 1 : 0;
		throw new TypeError(`refused a bound ${typeof value} value`);
	}
}));

const FIXTURE_DDL = [
	'CREATE TABLE t (id bigserial PRIMARY KEY, a text, b integer, z integer, c boolean)',
	'CREATE INDEX t_a_idx ON t (a)',
	'CREATE TABLE u (id bigserial PRIMARY KEY, e vector(3))',
	'CREATE TABLE d (id integer PRIMARY KEY)'
];

/** a fresh session whose catalog holds the fixture tables, read from the translator's own plans */
function fixture(): PgState {
	const state = createPgState();
	for (const sql of FIXTURE_DDL) {
		const plan = translatePg(sql, state).plan;
		if (plan.kind !== 'ddl') throw new Error(`fixture statement did not plan: ${sql}`);
		if (plan.effect.catalogSet !== undefined)
			state.db.catalog.set(plan.effect.catalogSet.name, plan.effect.catalogSet);
	}
	return state;
}

const isError = (plan: PgPlan): plan is Extract<PgPlan, { kind: 'error' }> => plan.kind === 'error';

describe('pg class table', () => {
	it('gives every row a unique id and a test id', () => {
		const ids = new Set<string>();
		for (const row of PG_CLASS_ROWS) {
			expect(ids.has(row.id), `duplicate ${row.id}`).toBe(false);
			ids.add(row.id);
			expect(row.test).toBe(`pg-translate: ${row.id}`);
			expect(row.example.length, row.id).toBeGreaterThan(0);
			expect(row.description.length, row.id).toBeGreaterThan(0);
		}
	});

	it('gives every row that is not supported or translated a reason', () => {
		for (const row of PG_CLASS_ROWS) {
			if (row.kind === 'supported' || row.kind === 'translated') continue;
			expect(row.reason.length, `${row.id} has no reason`).toBeGreaterThan(0);
		}
	});

	it('has a case for every row, and every refused row answers its own id', () => {
		const wrong: string[] = [];
		for (const row of PG_CLASS_ROWS) {
			if (EXECUTOR_ROWS.has(row.id)) continue;
			const { classes, plan } = translatePg(row.example, fixture());
			if (!classes.includes(row.id))
				wrong.push(`${row.id}: not noted, classes ${classes.join(',')}`);
			if (row.kind === 'refused') {
				if (!isError(plan) || plan.refused !== row.id)
					wrong.push(`${row.id}: expected a refusal, got ${JSON.stringify(plan)}`);
			} else if (isError(plan))
				wrong.push(`${row.id}: refused as ${plan.refused}: ${plan.message}`);
		}
		expect(wrong).toEqual([]);
	});
});

/** rows a statement cannot raise alone: they need an earlier statement of the same session */
const EXECUTOR_ROWS = new Set(['pg-aborted-transaction']);

/** a session over a real SQLite database, with the fixture tables created by the translator */
function session() {
	const { run, atomic } = memoryDatabase();
	const state = createPgState();
	const opts = { atomic };
	const exec = (sql: string, ...params: unknown[]): PgReply =>
		executePg(sql, params, run, state, opts);
	for (const sql of FIXTURE_DDL) {
		const reply = exec(sql);
		if (!reply.ok) throw new Error(`fixture ${sql}: ${reply.message}`);
	}
	return { exec, run, atomic, state };
}

function rowsOf(reply: PgReply): (string | null)[][] {
	if (!reply.ok) throw new Error(`${reply.sqlstate}: ${reply.message}`);
	return reply.rows;
}

describe('pg executor', () => {
	it('answers rows as text with the column types, and returning rows', () => {
		const { exec } = session();
		const ins = exec("INSERT INTO t (a, b, c) VALUES ('x', 1, true) RETURNING id, a");
		expect(ins).toMatchObject({ ok: true, tag: 'INSERT 0 1', rows: [['1', 'x']] });
		const sel = exec('SELECT a, b, c FROM t WHERE b = $1', 1);
		expect(sel).toMatchObject({
			ok: true,
			tag: 'SELECT 1',
			columns: [
				{ name: 'a', oid: 25 },
				{ name: 'b', oid: 23 },
				{ name: 'c', oid: 16 }
			],
			rows: [['x', '1', 't']]
		});
	});

	it('answers SQLSTATEs from the host, and refusals by class row', () => {
		const { exec } = session();
		exec("INSERT INTO t (id, a) VALUES (1, 'x')");
		expect(exec("INSERT INTO t (id, a) VALUES (1, 'y')")).toMatchObject({
			ok: false,
			sqlstate: '23505'
		});
		expect(exec('SELECT a FROM nope')).toMatchObject({ ok: false, sqlstate: '42P01' });
		expect(exec('SELECT array_agg(a) FROM t')).toMatchObject({
			ok: false,
			refused: 'pg-array',
			sqlstate: '0A000'
		});
		expect(exec('SELECT no_such_setting FROM t')).toMatchObject({ ok: false });
	});

	it('holds writes until COMMIT and drops them on ROLLBACK', () => {
		const { exec } = session();
		exec('BEGIN');
		exec("INSERT INTO t (a) VALUES ('held')");
		expect(rowsOf(exec('SELECT count(*) FROM t'))).toEqual([['1']]);
		exec('ROLLBACK');
		expect(rowsOf(exec('SELECT count(*) FROM t'))).toEqual([['0']]);
		exec('BEGIN');
		exec("INSERT INTO t (a) VALUES ('kept')");
		expect(exec('COMMIT')).toMatchObject({ ok: true, tag: 'COMMIT' });
		expect(rowsOf(exec('SELECT a FROM t'))).toEqual([['kept']]);
	});

	it('rewinds to a savepoint inside a transaction', () => {
		const { exec } = session();
		exec('BEGIN');
		exec("INSERT INTO t (a) VALUES ('first')");
		exec('SAVEPOINT s1');
		exec("INSERT INTO t (a) VALUES ('second')");
		exec('ROLLBACK TO SAVEPOINT s1');
		exec('COMMIT');
		expect(rowsOf(exec('SELECT a FROM t'))).toEqual([['first']]);
	});

	it('answers 25P02 for every statement after an error until ROLLBACK', () => {
		const { exec } = session();
		exec('BEGIN');
		expect(exec('SELECT a FROM nope')).toMatchObject({ ok: false, sqlstate: '42P01' });
		const after = exec('SELECT 1');
		expect(after).toMatchObject({
			ok: false,
			sqlstate: '25P02',
			classes: ['pg-select-plain', 'pg-aborted-transaction']
		});
		expect(exec('ROLLBACK')).toMatchObject({ ok: true, tag: 'ROLLBACK' });
		expect(exec('SELECT 1')).toMatchObject({ ok: true });
	});

	it('numbers serial values and answers currval from the session', () => {
		const { exec } = session();
		exec("INSERT INTO t (a) VALUES ('p')");
		exec("INSERT INTO t (a) VALUES ('q')");
		expect(rowsOf(exec("SELECT currval('t_id_seq')"))).toEqual([['2']]);
		expect(rowsOf(exec("SELECT nextval('t_id_seq')"))).toEqual([['3']]);
		expect(rowsOf(exec("SELECT setval('t_id_seq', 10)"))).toEqual([['10']]);
	});

	it('returns the same nearest rows as a brute-force scan across several chunks', () => {
		const { exec, state } = session();
		const vectors = Array.from({ length: 600 }, (_, i) => [i % 97, (i * 7) % 53, i % 5]);
		for (const v of vectors) exec(`INSERT INTO u (e) VALUES ('[${v.join(',')}]')`);
		expect(state.db.catalog.get('u')?.columns[1]?.dims).toBe(3);
		const query = '[10,20,2]';
		const q = parseVector(query);
		for (const [op, metric] of [
			['<->', 'l2'],
			['<=>', 'cosine'],
			['<#>', 'ip']
		] as const) {
			// NaN (a zero vector under cosine) sorts after every number, as PostgreSQL sorts it
			const rank = (d: number) => (Number.isNaN(d) ? 1 : 0);
			const expected = vectors
				.map((v, i) => ({
					id: i + 1,
					d: distance(metric, q, parseVector(`[${v.join(',')}]`))
				}))
				.sort((a, b) => rank(a.d) - rank(b.d) || a.d - b.d || a.id - b.id)
				.slice(0, 4)
				.map((x) => [String(x.id)]);
			const got = rowsOf(exec(`SELECT id FROM u ORDER BY e ${op} '${query}' LIMIT 4`));
			expect(got, op).toEqual(expected);
		}
	});

	it('refuses an advisory lock until the lock seam is wired', () => {
		const { exec } = session();
		expect(exec('SELECT pg_advisory_lock(1)')).toMatchObject({
			ok: false,
			refused: 'pg-advisory-lock',
			sqlstate: '0A000'
		});
	});

	it('reads the stored schema back into a new session over the same database', () => {
		const { run, atomic, exec } = session();
		exec("INSERT INTO t (a) VALUES ('kept')");
		const fresh = createPgState();
		const reply = executePg('SELECT a FROM t', [], run, fresh, { atomic });
		expect(rowsOf(reply)).toEqual([['kept']]);
		expect(fresh.db.catalog.has('t')).toBe(true);
	});
});

describe('pg bridge', () => {
	it('answers cfwPgExec in the reply shape, with bound values and refusals as replies', () => {
		const { run, atomic } = memoryDatabase();
		const site = {
			sql: {
				exec: (sql: string, ...params: unknown[]) => {
					const cursor = run(sql, ...params);
					return {
						columnNames: cursor.columnNames,
						raw: () => cursor.raw().toArray(),
						rowsRead: cursor.rowsRead,
						rowsWritten: cursor.rowsWritten
					};
				}
			},
			ctx: { storage: { transactionSync: atomic } }
		};
		const binary: Record<string, unknown> = {};
		installPgBridge(site as never, binary as never);
		const call = binary['cfwPgExec'] as (json: string) => string;
		const ask = (request: unknown) => JSON.parse(call(JSON.stringify(request)));
		expect(ask({ sql: 'CREATE TABLE t (id serial PRIMARY KEY, a text)' })).toMatchObject({
			ok: true
		});
		expect(ask({ sql: 'INSERT INTO t (a) VALUES ($1)', params: ['x'] })).toMatchObject({
			ok: true,
			tag: 'INSERT 0 1'
		});
		expect(ask({ sql: 'SELECT a FROM t' })).toMatchObject({ ok: true, rows: [['x']] });
		expect(ask({ sql: 'SELECT 1', params: [{}] })).toMatchObject({
			ok: false,
			sqlstate: '08P01'
		});
		expect(ask({ params: [] })).toMatchObject({
			ok: false,
			message: 'cfwPgExec needs a sql string'
		});
		expect(ask({ sql: 'SELECT array_agg(a) FROM t' })).toMatchObject({
			ok: false,
			refused: 'pg-array'
		});
	});
});

describe('pg rewrites against SQLite', () => {
	// node:sqlite 3.54.1 here; the Durable Object SQLite version is not written down in the docs
	const rowsFrom = (sql: string, ...params: unknown[]) => {
		const { exec } = session();
		return rowsOf(exec(sql, ...params));
	};

	it('ignores NULL arguments in GREATEST and LEAST, as PostgreSQL does', () => {
		expect(rowsFrom('SELECT GREATEST(NULL, 5), LEAST(NULL, 5), GREATEST(NULL, NULL)')).toEqual([
			['5', '5', null]
		]);
	});

	it('takes the maximum over an empty table with a bound value, as setval does', () => {
		expect(rowsFrom('SELECT GREATEST(MAX(id), $1) FROM t', 7)).toEqual([['7']]);
	});

	it('takes the exact power of ten from floor(log(10, x))', () => {
		expect(rowsFrom('SELECT floor(log(10, 1000)), floor(log(10, 999))')).toEqual([['3', '2']]);
		expect(rowsFrom('SELECT floor(log(10, 1000000000000000))')).toEqual([['15']]);
	});

	it('accepts an ON CONFLICT DO NOTHING with no target, and keeps the first row', () => {
		const { exec } = session();
		expect(exec("INSERT INTO t (id, a) VALUES (1, 'x') ON CONFLICT DO NOTHING").ok).toBe(true);
		expect(exec("INSERT INTO t (id, a) VALUES (1, 'y') ON CONFLICT DO NOTHING").ok).toBe(true);
		expect(rowsOf(exec('SELECT a FROM t'))).toEqual([['x']]);
	});

	it('expands SET (a, b) = (EXCLUDED.a, EXCLUDED.b) on conflict', () => {
		const { exec } = session();
		exec("INSERT INTO t (id, a, b) VALUES (1, 'x', 2)");
		const reply = exec(
			"INSERT INTO t (id, a, b) VALUES (1, 'y', 5) ON CONFLICT (id) DO UPDATE SET (a, b) = (EXCLUDED.a, EXCLUDED.b)"
		);
		expect(reply).toMatchObject({
			ok: true,
			classes: expect.arrayContaining(['pg-on-conflict-row-set'])
		});
		expect(rowsOf(exec('SELECT a, b FROM t'))).toEqual([['y', '5']]);
	});

	it('folds ASCII only in lower(), where PostgreSQL also folds the accented capital', () => {
		expect(rowsFrom("SELECT lower('ÉA')")).toEqual([['Éa']]);
	});

	it('rounds numeric ties away from zero, as SQLite does', () => {
		expect(rowsFrom('SELECT round(2.5), round(-2.5)')).toEqual([['3', '-3']]);
	});

	it('answers now() as the UTC statement time without a zone', () => {
		expect(rowsFrom('SELECT now()')[0]?.[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
	});

	it('answers LIKE with a custom ESCAPE character', () => {
		const { exec } = session();
		exec("INSERT INTO t (a) VALUES ('x%')");
		exec("INSERT INTO t (a) VALUES ('xy')");
		expect(rowsOf(exec("SELECT a FROM t WHERE a LIKE 'x!%' ESCAPE '!'"))).toEqual([['x%']]);
	});

	it('casts with CAST(x AS INTEGER) and CAST(x AS TEXT)', () => {
		expect(rowsFrom("SELECT CAST('5' AS INTEGER), CAST(7 AS TEXT)")).toEqual([['5', '7']]);
	});

	it('creates a bytea column', () => {
		const { exec } = session();
		expect(exec('CREATE TABLE bl (id bigserial PRIMARY KEY, body bytea)')).toMatchObject({
			ok: true
		});
	});
});

describe('pg install path', () => {
	it('answers bytea_output after ALTER DATABASE SET, and refuses another database', () => {
		const { exec } = session();
		expect(rowsOf(exec('SHOW bytea_output'))).toEqual([['hex']]);
		expect(exec('ALTER DATABASE "drupflare" SET bytea_output = \'escape\'')).toMatchObject({
			ok: true,
			tag: 'ALTER DATABASE'
		});
		expect(rowsOf(exec('SHOW bytea_output'))).toEqual([['escape']]);
		expect(exec('ALTER DATABASE "other" SET bytea_output = \'escape\'')).toMatchObject({
			ok: false,
			sqlstate: '3D000'
		});
	});

	it('records pg_trgm as installed, and refuses any other extension', () => {
		const { exec } = session();
		const check = 'SELECT installed_version FROM pg_available_extensions WHERE name = $1';
		expect(rowsOf(exec(check, 'pg_trgm'))).toEqual([[null]]);
		expect(exec('CREATE EXTENSION IF NOT EXISTS pg_trgm')).toMatchObject({
			ok: true,
			tag: 'CREATE EXTENSION'
		});
		expect(rowsOf(exec(check, 'pg_trgm'))).toEqual([['1.6']]);
		expect(exec('CREATE EXTENSION IF NOT EXISTS hstore')).toMatchObject({
			ok: false,
			refused: 'pg-create-extension',
			sqlstate: '0A000'
		});
	});

	it('lists the host functions in pg_proc, and accepts their CREATE OR REPLACE', () => {
		const { exec } = session();
		expect(rowsOf(exec("SELECT COUNT(*) FROM pg_proc WHERE proname = 'rand'"))).toEqual([
			['1']
		]);
		expect(rowsOf(exec("SELECT COUNT(*) FROM pg_proc WHERE proname = 'nope'"))).toEqual([
			['0']
		]);
		expect(
			exec(
				'CREATE OR REPLACE FUNCTION "substring_index"(text, text, integer) RETURNS text AS $$ SELECT $1 $$ LANGUAGE sql'
			)
		).toMatchObject({ ok: true, tag: 'CREATE FUNCTION' });
		expect(
			exec('CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql')
		).toMatchObject({ ok: false, sqlstate: '0A000' });
	});

	it('answers rand() in [0, 1), setseed() with a void, and json_typeof of a literal', () => {
		const { exec } = session();
		const r = rowsOf(exec('SELECT rand()'))[0]?.[0];
		expect(Number(r)).toBeGreaterThanOrEqual(0);
		expect(Number(r)).toBeLessThan(1);
		expect(exec('SELECT setseed(0.5)')).toMatchObject({ ok: true, rows: [[null]] });
		expect(rowsOf(exec(`SELECT json_typeof('{"a":1}')`))).toEqual([['object']]);
	});
});

describe('pg bound-parameter forms', () => {
	it('takes $n inside a vector cast and inside pg_get_serial_sequence', () => {
		const { exec } = session();
		expect(exec('INSERT INTO u (e) VALUES ($1::vector)', '[1,2,3]')).toMatchObject({
			ok: true
		});
		expect(rowsOf(exec("SELECT currval(pg_get_serial_sequence($1, 'id'))", 'u'))).toEqual([
			['1']
		]);
	});
});

describe('pg advisory locks through the bridge', () => {
	/** a bridge over the memory database, asked the way PHP asks it */
	function bridge() {
		const { run, atomic } = memoryDatabase();
		const site = {
			sql: {
				exec: (sql: string, ...params: unknown[]) => {
					const cursor = run(sql, ...params);
					return {
						columnNames: cursor.columnNames,
						raw: () => cursor.raw().toArray(),
						rowsRead: cursor.rowsRead,
						rowsWritten: cursor.rowsWritten
					};
				}
			},
			ctx: { storage: { transactionSync: atomic } }
		};
		const binary: Record<string, unknown> = {};
		installPgBridge(site as never, binary as never);
		const call = binary['cfwPgExec'] as (json: string) => string;
		return (sql: string) => JSON.parse(call(JSON.stringify({ sql }))) as PgReply;
	}

	it('refuses a key held by another request, and frees it when that request ends', async () => {
		const ask = bridge();
		let finish!: () => void;
		const gate = new Promise<void>((resolve) => (finish = resolve));
		const a = inRequest(async () => {
			const took = ask('SELECT pg_advisory_lock(1)');
			await gate;
			return { took, unlocked: ask('SELECT pg_advisory_unlock(1)') };
		});
		const b = await inRequest(async () => ({
			took: ask('SELECT pg_advisory_lock(1)'),
			tried: ask('SELECT pg_try_advisory_lock(1)')
		}));
		expect(b.took).toMatchObject({ ok: false, sqlstate: '55P03' });
		expect(b.tried).toMatchObject({ ok: true, rows: [['f']] });
		finish();
		const first = await a;
		expect(first.took).toMatchObject({ ok: true, tag: 'SELECT 1' });
		expect(first.unlocked).toMatchObject({ ok: true, rows: [['t']] });
		const after = await inRequest(async () => ask('SELECT pg_advisory_lock(1)'));
		expect(after).toMatchObject({ ok: true });
	});

	it('releases a request that throws, so its key is free for the next request', async () => {
		const ask = bridge();
		await expect(
			inRequest(async () => {
				ask('SELECT pg_advisory_lock(7)');
				throw new Error('boom');
			})
		).rejects.toThrow('boom');
		const next = await inRequest(async () => ask('SELECT pg_try_advisory_lock(7)'));
		expect(next).toMatchObject({ ok: true, rows: [['t']] });
	});
});

/** the statement a `?` form becomes, or the refusal as a thrown error */
function rewritten(sql: string, count: number): string {
	const bound = bindPlaceholders(sql, count);
	if (!bound.ok) throw new Error(bound.message);
	return bound.sql;
}

describe('pg placeholder contract', () => {
	it('rewrites ? to $n in order, including ?::vector and inside pg_get_serial_sequence', () => {
		const { exec } = session();
		expect(rewritten('INSERT INTO u (e) VALUES (?::vector)', 1)).toBe(
			'INSERT INTO u (e) VALUES ($1::vector)'
		);
		expect(exec(rewritten('INSERT INTO u (e) VALUES (?::vector)', 1), '[1,2,3]')).toMatchObject(
			{
				ok: true
			}
		);
		expect(
			rowsOf(exec(rewritten("SELECT currval(pg_get_serial_sequence(?, 'id'))", 1), 'u'))
		).toEqual([['1']]);
		expect(rewritten('SELECT ?, ?, ?', 3)).toBe('SELECT $1, $2, $3');
	});

	it('leaves a ? inside a string, a quoted identifier or a comment alone', () => {
		expect(bindPlaceholders(`SELECT '?', "a?", ? -- ?`, 1)).toEqual({
			ok: true,
			sql: `SELECT '?', "a?", $1 -- ?`,
			count: 1
		});
	});

	it('passes ?? and ?| through, because PostgreSQL lexes each as one operator', () => {
		expect(bindPlaceholders('SELECT a ?? b', 0)).toEqual({
			ok: true,
			sql: 'SELECT a ?? b',
			count: 0
		});
		expect(bindPlaceholders("SELECT data ?| array['k']", 0)).toMatchObject({
			ok: true,
			sql: "SELECT data ?| array['k']",
			count: 0
		});
	});

	it('refuses a mix of ? and $n in one statement', () => {
		expect(bindPlaceholders('SELECT ?, $1', 2)).toEqual({
			ok: false,
			message: 'cannot mix ? and $n placeholders in one statement'
		});
	});

	it('refuses a value count that does not match the statement, by name', () => {
		expect(bindPlaceholders('SELECT ?, ?', 1)).toEqual({
			ok: false,
			message: 'bind message supplies 1 parameters, but the statement requires 2'
		});
		expect(bindPlaceholders('SELECT $1, $2', 1)).toMatchObject({
			ok: false,
			message: 'bind message supplies 1 parameters, but the statement requires 2'
		});
		expect(bindPlaceholders('SELECT 1', 1)).toMatchObject({
			ok: false,
			message: 'bind message supplies 1 parameters, but the statement requires 0'
		});
	});

	it('answers cfwPgExec with ? values, and refuses a count mismatch as 08P01', () => {
		const { run, atomic } = memoryDatabase();
		const site = {
			sql: {
				exec: (sql: string, ...params: unknown[]) => {
					const cursor = run(sql, ...params);
					return {
						columnNames: cursor.columnNames,
						raw: () => cursor.raw().toArray(),
						rowsRead: cursor.rowsRead,
						rowsWritten: cursor.rowsWritten
					};
				}
			},
			ctx: { storage: { transactionSync: atomic } }
		};
		const binary: Record<string, unknown> = {};
		installPgBridge(site as never, binary as never);
		const ask = (request: unknown) =>
			JSON.parse((binary['cfwPgExec'] as (json: string) => string)(JSON.stringify(request)));
		ask({ sql: 'CREATE TABLE q (id serial PRIMARY KEY, a text)' });
		expect(ask({ sql: 'INSERT INTO q (a) VALUES (?)', params: ['y'] })).toMatchObject({
			ok: true,
			tag: 'INSERT 0 1'
		});
		expect(ask({ sql: 'SELECT a FROM q WHERE a = ?', params: [] })).toMatchObject({
			ok: false,
			sqlstate: '08P01',
			message: 'bind message supplies 0 parameters, but the statement requires 1'
		});
	});
});

describe('pg bytea_output and round', () => {
	it('writes bytea as hex by default, and in escape form after SET bytea_output = escape', () => {
		const { exec } = session();
		exec('CREATE TABLE bl (id bigserial PRIMARY KEY, body bytea)');
		exec('INSERT INTO bl (body) VALUES ($1)', new Uint8Array([0x61, 0x5c, 0x00, 0xff]));
		expect(rowsOf(exec('SELECT body FROM bl'))).toEqual([['\\x615c00ff']]);
		expect(exec("SET bytea_output = 'ESCAPE'")).toMatchObject({ ok: true });
		expect(rowsOf(exec('SHOW bytea_output'))).toEqual([['escape']]);
		expect(rowsOf(exec('SELECT body FROM bl'))).toEqual([['a\\\\\\000\\377']]);
		expect(exec("SET bytea_output = 'hex'")).toMatchObject({ ok: true });
		expect(rowsOf(exec('SELECT body FROM bl'))).toEqual([['\\x615c00ff']]);
	});

	it('refuses a bytea_output value other than hex or escape, by name', () => {
		const { exec } = session();
		expect(exec("SET bytea_output = 'base64'")).toMatchObject({
			ok: false,
			sqlstate: '22023',
			message: 'invalid value for parameter "bytea_output": "base64"'
		});
		expect(rowsOf(exec('SHOW bytea_output'))).toEqual([['hex']]);
	});

	it('rounds a float8 tie to even, as PostgreSQL does, and a numeric tie away from zero', () => {
		const { exec } = session();
		expect(
			rowsOf(
				exec(
					'SELECT round(2.5::float8), round(-2.5::float8), round(3.5::float8), round(0.5::float8), round(1.2::float8)'
				)
			)
		).toEqual([['2', '-2', '4', '0', '1']]);
		expect(rowsOf(exec('SELECT round(2.5::numeric), round(-2.5::numeric)'))).toEqual([
			['3', '-3']
		]);
	});

	it('notes the round row that covers the argument, and none for a numeric argument', () => {
		expect(translatePg('SELECT round(a) FROM t', fixture()).classes).toContain(
			'pg-round-unknown'
		);
		expect(
			translatePg('SELECT round(a::double precision) FROM t', fixture()).classes
		).toContain('pg-round-float');
		expect(translatePg('SELECT round(a::numeric) FROM t', fixture()).classes).not.toContain(
			'pg-round-unknown'
		);
	});
});

describe('pg bridge database name', () => {
	it('answers ALTER DATABASE for the name the bridge was given, and refuses the default', () => {
		const { run, atomic } = memoryDatabase();
		const site = {
			sql: {
				exec: (sql: string, ...params: unknown[]) => {
					const cursor = run(sql, ...params);
					return {
						columnNames: cursor.columnNames,
						raw: () => cursor.raw().toArray(),
						rowsRead: cursor.rowsRead,
						rowsWritten: cursor.rowsWritten
					};
				}
			},
			ctx: { storage: { transactionSync: atomic } }
		};
		const binary: Record<string, unknown> = {};
		installPgBridge(site as never, binary as never, { database: 'farm' });
		const ask = (request: unknown) =>
			JSON.parse((binary['cfwPgExec'] as (json: string) => string)(JSON.stringify(request)));
		expect(ask({ sql: 'ALTER DATABASE "farm" SET bytea_output = \'escape\'' })).toMatchObject({
			ok: true,
			tag: 'ALTER DATABASE'
		});
		expect(ask({ sql: 'SHOW bytea_output' })).toMatchObject({ ok: true, rows: [['escape']] });
		expect(ask({ sql: 'ALTER DATABASE "drupflare" SET bytea_output = \'hex\'' })).toMatchObject(
			{ ok: false, sqlstate: '3D000' }
		);
	});
});

describe('pg construct cases', () => {
	it('answers every case of every construct as it states', () => {
		const wrong: string[] = [];
		for (const construct of ALL_CONSTRUCTS) {
			for (const c of construct.cases) {
				const { classes, plan } = translatePg(c.sql, fixture());
				if (!classes.includes(construct.id))
					wrong.push(`${construct.id}: ${c.sql} did not note the id`);
				if (typeof c.becomes === 'string') {
					if (isError(plan))
						wrong.push(`${construct.id}: ${c.sql} refused: ${plan.message}`);
				} else if (!isError(plan) || plan.sqlstate !== c.becomes.sqlstate) {
					wrong.push(
						`${construct.id}: ${c.sql} expected ${c.becomes.sqlstate}, got ${JSON.stringify(plan)}`
					);
				}
			}
		}
		expect(wrong).toEqual([]);
	});
});
