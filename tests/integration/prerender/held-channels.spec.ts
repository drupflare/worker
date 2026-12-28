import { describe, expect, it } from 'vitest';
import { countingSql } from '../../../src/db/write/tally';
import { heldHostSql, heldRenderer, holdEffects } from '../../../src/do/prerender/held';
import type { PrerenderJob } from '../../../src/ops/prerender/types';

/**
 * One channel per case, against a fake module: each capability records whether it was reached.
 *
 * The control is the first case. Without the hold the mutating capability runs, so a spec that
 * only checked the refusal reply would pass for the wrong reason.
 */
type Calls = Record<string, number>;

/** a hold armed as a render arms it, so a case can call the wrapped capabilities directly */
function holdActive(binary: Record<string, unknown>) {
	const held = holdEffects(binary);
	held.setActive(true);
	return held;
}

function fakeModule(): { binary: Record<string, unknown>; calls: Calls } {
	const calls: Calls = {};
	const counted =
		(name: string, reply: unknown) =>
		(..._args: unknown[]) => {
			calls[name] = (calls[name] ?? 0) + 1;
			return typeof reply === 'string' ? reply : JSON.stringify(reply);
		};
	const binary: Record<string, unknown> = {
		cfwSqlExec: counted('cfwSqlExec', { ok: true, rows: [] }),
		cfwSqlTxn: counted('cfwSqlTxn', { ok: true }),
		cfwMysqlExec: counted('cfwMysqlExec', { ok: true }),
		cfwMail: counted('cfwMail', { ok: true }),
		cfwFetch: counted('cfwFetch', { ok: true }),
		cfwTcp: counted('cfwTcp', { ok: true }),
		cfwFileWrite: counted('cfwFileWrite', { ok: true }),
		cfwFileDelete: counted('cfwFileDelete', { ok: true }),
		cfwSettings: counted('cfwSettings', { ok: true }),
		cfwLog: counted('cfwLog', { ok: true }),
		cfwFlag: true
	};
	return { binary, calls };
}

const sqlExec = (sql: string) => JSON.stringify({ sql, params: [] });
const sqlTxn = (statements: string[], read?: string) =>
	JSON.stringify({
		statements: statements.map((sql) => ({ sql, params: [] })),
		commit: true,
		read: read === undefined ? null : { sql: read, params: [] }
	});

describe('held render: what each channel does', () => {
	it('control: without the hold a mutating capability is reached', () => {
		const { binary, calls } = fakeModule();
		(binary.cfwMail as (json: string) => unknown)('{}');
		expect(calls.cfwMail).toBe(1);
	});

	it('database: an authoritative SQL write is refused before the bridge runs', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		const reply = JSON.parse(
			(binary.cfwSqlExec as (json: string) => string)(
				sqlExec('DELETE FROM sessions WHERE sid = ?')
			)
		);
		expect(calls.cfwSqlExec ?? 0).toBe(0);
		expect(reply.ok).toBe(false);
		expect(held.take()).toEqual([
			{ kind: 'database', detail: 'cfwSqlExec DELETE FROM sessions WHERE sid = ?' }
		]);
	});

	it('database: a read and a replica-local cache fill pass through untouched', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		const exec = binary.cfwSqlExec as (json: string) => string;
		exec(sqlExec('SELECT uid FROM users_field_data WHERE uid = ?'));
		exec(sqlExec('INSERT INTO cache_dynamic_page_cache (cid) VALUES (?)'));
		exec(sqlExec('INSERT OR REPLACE INTO cfw_page (path) VALUES (?)'));
		expect(calls.cfwSqlExec).toBe(3);
		expect(held.take()).toEqual([]);
	});

	it('database: one authoritative statement in a transaction refuses the whole call', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		const txn = binary.cfwSqlTxn as (json: string) => string;
		txn(sqlTxn(['INSERT INTO cache_render (cid) VALUES (?)', 'UPDATE users SET access = 1']));
		expect(calls.cfwSqlTxn ?? 0).toBe(0);
		expect(held.take()).toEqual([
			{ kind: 'database', detail: 'cfwSqlTxn UPDATE users SET access = 1' }
		]);
	});

	it('database: a compound statement is refused even when its first keyword is a read', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSqlExec as (json: string) => string)(sqlExec('SELECT 1; DELETE FROM users'));
		expect(calls.cfwSqlExec ?? 0).toBe(0);
		expect(held.take()).toHaveLength(1);
	});

	it('database: a read-only transaction with a speculative read passes', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSqlTxn as (json: string) => string)(
			sqlTxn(['SELECT 1'], 'SELECT uid FROM users_field_data')
		);
		expect(calls.cfwSqlTxn).toBe(1);
		expect(held.take()).toEqual([]);
	});

	it('database: a payload that cannot be read is refused, not forwarded', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSqlExec as (json: string) => string)('not json');
		expect(calls.cfwSqlExec ?? 0).toBe(0);
		expect(held.take()).toEqual([
			{ kind: 'database', detail: 'cfwSqlExec payload could not be read' }
		]);
	});

	it('queue tables: a write to the mail queue is reported as mail, not as a row', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSqlExec as (json: string) => string)(
			sqlExec('INSERT INTO cfw_mail_queue (payload) VALUES (?)')
		);
		expect(calls.cfwSqlExec ?? 0).toBe(0);
		expect(held.take()).toEqual([
			{ kind: 'mail', detail: 'cfwSqlExec INSERT INTO cfw_mail_queue (payload) VALUES (?)' }
		]);
	});

	it('queue tables: a mirror queue write is reported as queue', () => {
		const { binary } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSqlExec as (json: string) => string)(
			sqlExec('INSERT INTO cfw_page_mirror_queue (path) VALUES (?)')
		);
		expect(held.take()[0]?.kind).toBe('queue');
	});

	it('mail: a send is refused before it is queued and reports as mail', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		const reply = JSON.parse((binary.cfwMail as (json: string) => string)('{"to":"a@b.c"}'));
		expect(calls.cfwMail ?? 0).toBe(0);
		expect(reply.ok).toBe(false);
		expect(held.take()).toEqual([{ kind: 'mail', detail: 'cfwMail would commit an effect' }]);
	});

	it('http: an outbound fetch and a raw socket are both refused as http', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwFetch as (json: string) => string)('{"url":"https://example.org/"}');
		(binary.cfwTcp as (json: string) => string)('{}');
		expect(calls.cfwFetch ?? 0).toBe(0);
		expect(calls.cfwTcp ?? 0).toBe(0);
		expect(held.take().map((r) => r.kind)).toEqual(['http', 'http']);
	});

	it('file: a write and a delete are refused as file', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwFileWrite as (json: string) => string)('{}');
		(binary.cfwFileDelete as (json: string) => string)('{}');
		expect(calls.cfwFileWrite ?? 0).toBe(0);
		expect(calls.cfwFileDelete ?? 0).toBe(0);
		expect(held.take().map((r) => r.kind)).toEqual(['file', 'file']);
	});

	it('stored state: an unclassified mutating capability is refused as database', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwSettings as (json: string) => string)('{}');
		expect(calls.cfwSettings ?? 0).toBe(0);
		expect(held.take()).toEqual([
			{ kind: 'database', detail: 'cfwSettings would commit an effect' }
		]);
	});

	it('safe capabilities and non-function members are left alone', () => {
		const { binary, calls } = fakeModule();
		const held = holdActive(binary);
		(binary.cfwLog as (json: string) => string)('{}');
		expect(calls.cfwLog).toBe(1);
		expect(binary.cfwFlag).toBe(true);
		expect(held.take()).toEqual([]);
	});

	it('idempotent: holding twice records one refusal per call, not two', () => {
		const { binary } = fakeModule();
		holdActive(binary);
		const held = holdActive(binary);
		(binary.cfwMail as (json: string) => string)('{}');
		expect(held.take()).toHaveLength(1);
	});
});

/**
 * The object's counting handle over a recording store, wired the way the object wires it: the hold
 * is asked per statement there, so a connection that kept its bridge from before the wrap still meets it.
 */
function hostSql(binary: Record<string, unknown>) {
	const ran: string[] = [];
	const store = {
		exec: (text: string) => {
			ran.push(text);
			return { rowsWritten: 0, rowsRead: 0, toArray: () => [] };
		}
	};
	const sql = countingSql(
		store,
		() => undefined,
		undefined,
		undefined,
		(text) => heldHostSql(binary, text)
	);
	return { sql, ran };
}

/** a bridge in the shape the object installs: one statement, answered with the `ok` envelope */
function bridgeOver(sql: { exec: (text: string) => unknown }) {
	return (json: string): string => {
		try {
			sql.exec(JSON.parse(json).sql);
			return JSON.stringify({ ok: true });
		} catch (error) {
			return JSON.stringify({ ok: false, error: String((error as Error).message) });
		}
	};
}

describe('held render: the host SQL handle', () => {
	it('control: without the hold a bridge captured at boot writes through', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		const connection = bridgeOver(sql);
		connection(sqlExec('DELETE FROM sessions WHERE sid = ?'));
		expect(ran).toEqual(['DELETE FROM sessions WHERE sid = ?']);
	});

	it('a bridge captured before the hold is refused at the host handle and reported', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		binary.cfwSqlExec = bridgeOver(sql);
		const connection = binary.cfwSqlExec as (json: string) => string;
		const held = holdActive(binary);
		const reply = JSON.parse(connection(sqlExec('DELETE FROM sessions WHERE sid = ?')));
		expect(reply.ok).toBe(false);
		expect(ran).toEqual([]);
		expect(held.take()).toEqual([
			{ kind: 'database', detail: 'host DELETE FROM sessions WHERE sid = ?' }
		]);
	});

	it('a key_value upsert and a watchdog insert are dropped without a refusal', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		binary.cfwSqlExec = bridgeOver(sql);
		const connection = binary.cfwSqlExec as (json: string) => string;
		const held = holdActive(binary);
		const upsert = connection(
			sqlExec(
				'INSERT INTO "key_value" ("collection", "name", "value") VALUES (?, ?, ?) ON CONFLICT ("collection", "name") DO UPDATE SET "value" = EXCLUDED."value"'
			)
		);
		const log = connection(
			sqlExec('INSERT INTO "watchdog" ("uid", "type", "message") VALUES (?, ?, ?)')
		);
		expect(JSON.parse(upsert).ok).toBe(true);
		expect(JSON.parse(log).ok).toBe(true);
		expect(ran).toEqual([]);
		expect(held.take()).toEqual([]);
	});

	it('a key_value delete is a cache invalidation and is dropped like its upserts', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		binary.cfwSqlExec = bridgeOver(sql);
		const connection = binary.cfwSqlExec as (json: string) => string;
		const held = holdActive(binary);
		expect(JSON.parse(connection(sqlExec('DELETE FROM "key_value" WHERE "name" = ?'))).ok).toBe(
			true
		);
		expect(ran).toEqual([]);
		expect(held.take()).toEqual([]);
	});

	it('the session expiry sweep PHP runs at random is dropped, named placeholder and all', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		binary.cfwSqlExec = bridgeOver(sql);
		const connection = binary.cfwSqlExec as (json: string) => string;
		const held = holdActive(binary);
		const sweep = connection(
			sqlExec('DELETE FROM "sessions" WHERE "timestamp" < :db_condition_placeholder_0')
		);
		expect(JSON.parse(sweep).ok).toBe(true);
		expect(ran).toEqual([]);
		expect(held.take()).toEqual([]);
	});

	it('a schema ensure that already holds its table is dropped, not refused', () => {
		const { binary } = fakeModule();
		const { sql, ran } = hostSql(binary);
		binary.cfwSqlExec = bridgeOver(sql);
		const connection = binary.cfwSqlExec as (json: string) => string;
		const held = holdActive(binary);
		const ensure = connection(
			sqlExec('CREATE TABLE IF NOT EXISTS cfw_repl_log ( generation INTEGER PRIMARY KEY )')
		);
		expect(JSON.parse(ensure).ok).toBe(true);
		expect(ran).toEqual([]);
		expect(held.take()).toEqual([]);
	});
});

describe('held renderer: refusals are per render', () => {
	const job: PrerenderJob = { path: '/', reason: 'link', priority: 1, depth: 1 };

	it('reports the refusals of one render and none of the next', async () => {
		const { binary } = fakeModule();
		let renders = 0;
		const renderer = heldRenderer({
			binary: () => binary,
			serve: async () => {
				renders += 1;
				if (renders === 1) (binary.cfwMail as (json: string) => string)('{}');
				return { status: 200, headers: [], body: 'ok' };
			}
		});
		const first = await renderer.render(job, []);
		const second = await renderer.render(job, []);
		expect(first.refused).toEqual([{ kind: 'mail', detail: 'cfwMail would commit an effect' }]);
		expect(second.refused).toEqual([]);
		expect(second.status).toBe(200);
	});

	it('refuses to render before the interpreter has booted', async () => {
		const renderer = heldRenderer({
			binary: () => undefined,
			serve: async () => ({ status: 200, headers: [], body: '' })
		});
		await expect(renderer.render(job, [])).rejects.toThrow('not booted');
	});
});

describe('held render: the hold is scoped to the render in flight', () => {
	const job: PrerenderJob = { path: '/', reason: 'link', priority: 1, depth: 1 };
	const SITE_WRITE = 'DELETE FROM "sessions" WHERE "sid" = ?';
	const OWN_WRITE = 'UPDATE cfw_outbox_http SET lease = 1';
	// durabledb flushes its capsules through the guarded handle, sometimes mid-render
	const STORE_WRITE = 'INSERT INTO __ddb_capsule(slot, seq) VALUES (?, ?)';

	it('after a held render a site write runs and the own tables of the object still write', async () => {
		const { binary } = fakeModule();
		const renderer = heldRenderer({
			binary: () => binary,
			serve: async () => ({ status: 200, headers: [], body: 'ok' })
		});
		await renderer.render(job, []);
		expect(heldHostSql(binary, SITE_WRITE)).toBe(false);
		expect(heldHostSql(binary, OWN_WRITE)).toBe(false);
	});

	it('during a held render the own tables of the object still write and a site write is held', async () => {
		const { binary } = fakeModule();
		const seen: Record<string, unknown> = {};
		const renderer = heldRenderer({
			binary: () => binary,
			serve: async () => {
				seen.own = heldHostSql(binary, OWN_WRITE);
				seen.store = heldHostSql(binary, STORE_WRITE);
				try {
					heldHostSql(binary, SITE_WRITE);
					seen.site = 'ran';
				} catch (error) {
					seen.site = (error as Error).message;
				}
				return { status: 200, headers: [], body: 'ok' };
			}
		});
		await renderer.render(job, []);
		expect(seen.own).toBe(false);
		expect(seen.store).toBe(false);
		expect(String(seen.site)).toContain('held render');
	});
});
