import { describe, expect, it } from 'vitest';
import { emptyTally, tallyWrite, type WriteTally } from '../../../../src/db/write/tally';
import { EXPIRED_ROW_RULES } from '../../../../src/ops/cron';
import {
	ReplicaRequiresPrimary,
	authoritativeWrites,
	classifyCapability,
	drupalSessionRowId,
	enforceReadOnly,
	expiryGcTable,
	fenceAllows,
	isProvenRead,
	isReplicaLocalTable,
	mysqlStatementAllowedOnReplica,
	statementAllowedOnReplica
} from '../../../../src/ops/replica/policy';

/**
 * The guard that makes a replica unable to commit an authoritative side effect.
 *
 * Every assertion here is about the FAIL-CLOSED direction. A test that only proves the known
 * mutating capabilities are refused would pass against a deny-list, and a deny-list is the thing
 * this module exists not to be.
 */

type Fake = Record<string, unknown>;

/** a module carrying one capability plus the boolean flag the service provider probes */
function fakeBinary(over: Fake = {}): Fake {
	return {
		cfwCanSuspend: false,
		cfwStats: () => '{"queryCount":3}',
		cfwSqlExec: (json: string) => `exec:${json}`,
		cfwSqlTxn: (json: string) => `txn:${json}`,
		cfwMail: () => '{"ok":true}',
		notACapability: () => 'untouched',
		...over
	};
}

const exec = (sql: string) => JSON.stringify({ sql, params: [] });
const txn = (statements: string[], read?: string) =>
	JSON.stringify({
		statements: statements.map((sql) => ({ sql })),
		commit: true,
		...(read === undefined ? {} : { read: { sql: read } })
	});

describe('a table is authoritative unless it is named local', () => {
	it('treats the derived tiers and the host bookkeeping as replica-local', () => {
		for (const table of [
			'cache_render',
			'cache_default',
			'?storage.setAlarm',
			'cfw_page',
			'cfw_shell',
			'cfw_meta',
			'cfw_health'
		]) {
			expect(isReplicaLocalTable(table), table).toBe(true);
		}
	});

	/**
	 * The three that a `cfw_` prefix rule would have swept in, each holding committed state: a
	 * queued message, durable file bytes, and an outbound request nobody has made yet.
	 */
	it('does not extend the local set to the host prefix', () => {
		for (const table of ['cfw_mail_queue', 'cfw_file', 'cfw_http_queue']) {
			expect(isReplicaLocalTable(table), table).toBe(false);
		}
	});

	it('treats an unknown table as authoritative', () => {
		expect(isReplicaLocalTable('some_module_state')).toBe(false);
		expect(isReplicaLocalTable('')).toBe(false);
	});

	it('reports rows and statements separately, so an attempt that wrote nothing is still visible', () => {
		const found = authoritativeWrites({
			byTable: { cache_render: 40, key_value: 2 },
			statementsByTable: { cache_render: 12, key_value: 2, flood: 1 }
		});
		expect(found).toEqual([
			{ table: 'key_value', rows: 2, statements: 2 },
			// a DELETE that matched nothing here would match on an object whose state differs
			{ table: 'flood', rows: 0, statements: 1 }
		]);
	});
});

describe('a statement is a write unless it is proven a read', () => {
	it('accepts the read forms Drupal issues', () => {
		expect(isProvenRead('SELECT * FROM node')).toBe(true);
		expect(isProvenRead('  select 1')).toBe(true);
		expect(isProvenRead('PRAGMA table_info("node")')).toBe(true);
		expect(isProvenRead('PRAGMA index_list(node)')).toBe(true);
		expect(isProvenRead('EXPLAIN QUERY PLAN SELECT 1')).toBe(true);
	});

	it('refuses every mutating form', () => {
		for (const sql of [
			'INSERT INTO key_value VALUES (1)',
			'UPDATE users SET name = "x"',
			'DELETE FROM sessions',
			'REPLACE INTO cache_render VALUES (1)',
			'CREATE TABLE x (a INT)',
			'DROP TABLE x',
			'ALTER TABLE x ADD COLUMN b INT',
			'VACUUM',
			'BEGIN',
			'COMMIT'
		]) {
			expect(isProvenRead(sql), sql).toBe(false);
		}
	});

	/** SQLite accepts a CTE in front of INSERT/UPDATE/DELETE, so telling them apart needs a parser */
	it('refuses a CTE rather than guessing what follows it', () => {
		expect(isProvenRead('WITH t AS (SELECT 1) SELECT * FROM t')).toBe(false);
		expect(isProvenRead('WITH t AS (SELECT 1) INSERT INTO x SELECT * FROM t')).toBe(false);
	});

	/** `PRAGMA x = y` sets; only the call form introspects */
	it('refuses a PRAGMA that assigns', () => {
		expect(isProvenRead('PRAGMA journal_mode = WAL')).toBe(false);
	});

	it('refuses an empty or unrecognised statement', () => {
		expect(isProvenRead('')).toBe(false);
		expect(isProvenRead('ATTACH DATABASE ":memory:" AS other')).toBe(false);
	});

	/**
	 * A COMPOUND IS NOT A PROVEN READ WHATEVER IT STARTS WITH, and this leaf branch had never
	 * executed: every case above is a single statement.
	 *
	 * `sql.exec()` runs every statement in the string it is handed and every classifier reads the
	 * LEADING keyword, so `SELECT 1; DELETE FROM users` would classify as a read and then mutate
	 * authoritative state on a lane. The admission path guards this too; the check is repeated at
	 * the leaf because the function is exported and a future caller reaching it directly would
	 * reopen the hole.
	 */
	it.each([
		['a read then a delete', 'SELECT 1; DELETE FROM users'],
		['a read then an insert', 'SELECT * FROM node; INSERT INTO key_value VALUES (1)'],
		['a pragma then a write', 'PRAGMA table_info("node"); UPDATE users SET name = "x"'],
		['an explain then a drop', 'EXPLAIN SELECT 1; DROP TABLE users'],
		['two reads, which is still unparsed', 'SELECT 1; SELECT 2']
	])('refuses %s', (_label, sql) => {
		expect(isProvenRead(sql), sql).toBe(false);
	});

	// one TRAILING separator is not a second statement, or Drupal's own single statements would
	// each cost a hop to the primary
	it('takes a single statement with a trailing semicolon as the read it is', () => {
		expect(isProvenRead('SELECT * FROM node;')).toBe(true);
		expect(isProvenRead('SELECT * FROM node;  ')).toBe(true);
		expect(isProvenRead('PRAGMA table_info("node");')).toBe(true);
	});
});

/**
 * The reconciliation between the two allow-lists, and it is the half that was wrong first.
 *
 * `isProvenRead()` alone refuses `INSERT INTO cache_render`, so a replica could not fill its own
 * cache bins and would re-render every request -- the thing the topology exists to avoid.
 */
describe('a replica may write the tables it is allowed to own', () => {
	it('lets a write through when its target is replica-local', () => {
		for (const sql of [
			'INSERT INTO cache_render (cid, data) VALUES (?, ?)',
			'INSERT OR REPLACE INTO cache_default (cid) VALUES (?)',
			'DELETE FROM cache_discovery WHERE cid = ?',
			'UPDATE cfw_page SET html = ? WHERE path = ?',
			'CREATE TABLE IF NOT EXISTS cfw_shell (path TEXT)'
		]) {
			expect(statementAllowedOnReplica(sql), sql).toBe(true);
		}
	});

	it('still refuses a write to an authoritative table', () => {
		for (const sql of [
			'INSERT INTO key_value (name) VALUES (?)',
			'UPDATE users_field_data SET access = ?',
			'DELETE FROM sessions WHERE sid = ?',
			'INSERT INTO cfw_mail_queue (id) VALUES (?)'
		]) {
			expect(statementAllowedOnReplica(sql), sql).toBe(false);
		}
	});

	/** `writeTargetTable()` answers null for a read AND for a write it cannot parse; null refuses */
	it('refuses a write whose target cannot be parsed', () => {
		expect(
			statementAllowedOnReplica(
				'WITH t AS (SELECT 1) INSERT INTO cache_render SELECT * FROM t'
			)
		).toBe(false);
		expect(statementAllowedOnReplica('VACUUM')).toBe(false);
	});

	/**
	 * BOTH ALLOW-LISTS READ THE LEADING KEYWORD, so a compound slipped an authoritative write past
	 * whichever one classified its first statement. `sql.exec()` runs the whole string, and this
	 * project delivers customer modules through `/git`, `/install` and `/modify` -- so the SQL a
	 * lane sees is not only the SQL core generates.
	 */
	it('refuses a compound statement, whichever half would have classified it', () => {
		expect(statementAllowedOnReplica('SELECT 1; DELETE FROM users')).toBe(false);
		expect(
			statementAllowedOnReplica(
				'INSERT INTO cache_render (cid) VALUES (?); UPDATE users SET name = ?'
			)
		).toBe(false);
		expect(statementAllowedOnReplica('PRAGMA table_info(node); DROP TABLE users')).toBe(false);
	});

	/** the control: a single statement keeps working, with or without its terminator */
	it('does not refuse a lone statement that merely ends in a semicolon', () => {
		expect(statementAllowedOnReplica('SELECT * FROM node;')).toBe(true);
		expect(statementAllowedOnReplica('INSERT INTO cache_render (cid) VALUES (?); ')).toBe(true);
		expect(statementAllowedOnReplica('DELETE FROM sessions WHERE timestamp < ?;')).toBe(true);
	});
});

describe('the guard walks what is installed, not a list', () => {
	it('refuses a capability nobody has classified', () => {
		const binary = fakeBinary({ cfwSomethingNew: () => 'reached' });
		enforceReadOnly(binary);
		expect(() => (binary.cfwSomethingNew as () => unknown)()).toThrow(ReplicaRequiresPrimary);
	});

	/**
	 * `cfwOidcClaims` deletes a durable ticket and `cfwTcp` queues an outbound exchange. Both are
	 * installed on the module and NEITHER is in `CROSSING_NAMES`, which is the drift this guard is
	 * built not to inherit.
	 */
	it('refuses the two installed capabilities the crossings census does not name', () => {
		const binary = fakeBinary({ cfwOidcClaims: () => 'reached', cfwTcp: () => 'reached' });
		enforceReadOnly(binary);
		expect(classifyCapability('cfwOidcClaims')).toBe('mutating');
		expect(classifyCapability('cfwTcp')).toBe('mutating');
		expect(() => (binary.cfwOidcClaims as () => unknown)()).toThrow(ReplicaRequiresPrimary);
		expect(() => (binary.cfwTcp as () => unknown)()).toThrow(ReplicaRequiresPrimary);
	});

	it('leaves the suspension flag a boolean and leaves non-capabilities alone', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		expect(binary.cfwCanSuspend).toBe(false);
		expect((binary.notACapability as () => string)()).toBe('untouched');
	});

	it('reports a verdict for every capability it wrapped', () => {
		const binary = fakeBinary();
		const guard = enforceReadOnly(binary);
		expect(guard.wrapped).toEqual({
			cfwStats: 'safe',
			cfwSqlExec: 'per-call',
			cfwSqlTxn: 'per-call',
			cfwMail: 'mutating'
		});
	});
});

describe('a refusal happens before the inner call, which is what makes the retry safe', () => {
	it('never reaches a mutating capability', () => {
		let reached = 0;
		const binary = fakeBinary({
			cfwMail: () => {
				reached += 1;
				return 'sent';
			}
		});
		const guard = enforceReadOnly(binary);
		expect(() => (binary.cfwMail as () => unknown)()).toThrow(/requires the primary/);
		expect(reached).toBe(0);
		expect(guard.didMutate()).toBe(false);
	});

	it('never reaches the driver for a write statement', () => {
		let reached = 0;
		const binary = fakeBinary({
			cfwSqlExec: (json: string) => {
				reached += 1;
				return json;
			}
		});
		const guard = enforceReadOnly(binary);
		expect(() =>
			(binary.cfwSqlExec as (j: string) => unknown)(exec('DELETE FROM sessions'))
		).toThrow(ReplicaRequiresPrimary);
		expect(reached).toBe(0);
		expect(guard.didMutate()).toBe(false);
	});

	it('hands each refusal to the caller with the statement that caused it', () => {
		const seen: ReplicaRequiresPrimary[] = [];
		const binary = fakeBinary();
		enforceReadOnly(binary, (refusal) => seen.push(refusal));
		expect(() =>
			(binary.cfwSqlExec as (j: string) => unknown)(exec('INSERT INTO key_value VALUES (1)'))
		).toThrow();
		expect(seen).toHaveLength(1);
		expect(seen[0]?.capability).toBe('cfwSqlExec');
		expect(seen[0]?.detail).toContain('INSERT INTO key_value');
	});
});

describe('the MySQL capability is classified per call, on MySQL text', () => {
	const mysql = (binary: Fake) => binary.cfwMysqlExec as (j: string) => unknown;

	it('is per-call and is not on the list of capabilities that need no check', () => {
		expect(classifyCapability('cfwMysqlExec')).toBe('per-call');
		expect(enforceReadOnly(fakeBinary({ cfwMysqlExec: () => '{}' })).wrapped.cfwMysqlExec).toBe(
			'per-call'
		);
	});

	it('lets the connect statements and the catalog reads through to the host', () => {
		const binary = fakeBinary({ cfwMysqlExec: (json: string) => `mysql:${json}` });
		enforceReadOnly(binary);
		for (const sql of [
			'SELECT option_value FROM wp_options WHERE option_name = ?',
			'SELECT FOUND_ROWS()',
			"SET SESSION sql_mode='NO_ZERO_IN_DATE'",
			'SET NAMES utf8mb4',
			'SHOW FULL COLUMNS FROM wp_options',
			'DESCRIBE wp_options'
		]) {
			expect(mysqlStatementAllowedOnReplica(sql), sql).toBe(true);
			expect(mysql(binary)(exec(sql))).toBe(`mysql:${exec(sql)}`);
		}
	});

	it('refuses every write and every other SET before the inner call', () => {
		let reached = 0;
		const binary = fakeBinary({
			cfwMysqlExec: () => {
				reached += 1;
				return '{}';
			}
		});
		const guard = enforceReadOnly(binary);
		for (const sql of [
			"INSERT INTO wp_options (option_name) VALUES ('a')",
			"UPDATE wp_options SET option_value = 'x'",
			'DELETE FROM wp_options',
			'REPLACE INTO wp_options (option_name) VALUES (1)',
			'CREATE TABLE t (a int)',
			'SET autocommit = 0',
			'SELECT 1; DELETE FROM wp_options',
			'/* x */ DELETE FROM wp_options'
		]) {
			expect(mysqlStatementAllowedOnReplica(sql), sql).toBe(false);
			expect(() => mysql(binary)(exec(sql)), sql).toThrow(ReplicaRequiresPrimary);
		}
		expect(reached).toBe(0);
		expect(guard.didMutate()).toBe(false);
	});

	it('names the exec bridge, not a transaction, when a write cannot be forwarded', () => {
		const binary = fakeBinary({ cfwMysqlExec: () => '{}' });
		enforceReadOnly(binary, undefined, () => {});
		expect(() => mysql(binary)(exec('DELETE FROM wp_options'))).toThrow(
			/a write on the exec bridge cannot be rolled back/
		);
	});

	it('keeps the SQLite guard strict, where SET and SHOW are not reads', () => {
		for (const sql of ['SET NAMES utf8mb4', 'SHOW TABLES', 'DESCRIBE wp_options']) {
			expect(statementAllowedOnReplica(sql), sql).toBe(false);
		}
	});

	it('refuses a payload it cannot read', () => {
		const binary = fakeBinary({ cfwMysqlExec: () => '{}' });
		enforceReadOnly(binary);
		expect(() => mysql(binary)('not json')).toThrow(/statement payload could not be read/);
	});
});

describe('the SQL capabilities are classified per call', () => {
	it('lets a read through to the driver unchanged', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		const payload = exec('SELECT nid FROM node WHERE nid = 1');
		expect((binary.cfwSqlExec as (j: string) => unknown)(payload)).toBe(`exec:${payload}`);
	});

	it('lets an all-read transaction through, including its speculative read', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		const payload = txn(['SELECT 1', 'PRAGMA table_info("node")'], 'SELECT 2');
		expect((binary.cfwSqlTxn as (j: string) => unknown)(payload)).toBe(`txn:${payload}`);
	});

	it('refuses a transaction where a single statement writes', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		expect(() =>
			(binary.cfwSqlTxn as (j: string) => unknown)(
				txn(['SELECT 1', 'UPDATE users SET name = "x"', 'SELECT 2'])
			)
		).toThrow(/not a read and not replica-local: UPDATE users/);
	});

	/** the speculative read rides alongside the buffer and is a read BY CONSTRUCTION, so it is checked */
	it('refuses a transaction whose speculative read is not a read', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		expect(() =>
			(binary.cfwSqlTxn as (j: string) => unknown)(txn(['SELECT 1'], 'DELETE FROM flood'))
		).toThrow(/not a read and not replica-local: DELETE FROM flood/);
	});

	it('refuses a payload it cannot read rather than passing it through', () => {
		const binary = fakeBinary();
		enforceReadOnly(binary);
		for (const payload of ['not json', JSON.stringify({ noSql: true }), '']) {
			expect(() => (binary.cfwSqlExec as (j: string) => unknown)(payload)).toThrow(
				/statement payload could not be read/
			);
		}
		expect(() =>
			(binary.cfwSqlTxn as (j: string) => unknown)(
				JSON.stringify({ statements: [{ no: 1 }] })
			)
		).toThrow(/statement payload could not be read/);
	});
});

/**
 * The expiry sweep, which is one table carrying two effects.
 *
 * `tests/integration/forms/session-gc.spec.ts` is where the mechanism is measured on the real interpreter:
 * `session.gc_probability` is 1 in 100, so PHP sweeps `sessions` on ~1% of `session_start()` calls,
 * and that is what `replica/invariant.spec.ts` had been reporting as an unattributed flake. Here is
 * the classification on its own, with no interpreter in the way.
 */
describe('an expiry sweep is not an authoritative write', () => {
	const SWEEP = 'DELETE FROM "sessions" WHERE "timestamp" < ?';

	it('recognises the sweep and nothing that merely resembles it', () => {
		expect(expiryGcTable(SWEEP)).toBe('sessions');
		expect(expiryGcTable('delete from sessions where timestamp < ?')).toBe('sessions');
		// anchored at both ends, so an extra predicate is a different statement
		expect(
			expiryGcTable('DELETE FROM sessions WHERE timestamp < ? OR uid = ?')
		).toBeUndefined();
		expect(expiryGcTable('DELETE FROM sessions WHERE sid = ?')).toBeUndefined();
		expect(expiryGcTable('DELETE FROM users_field_data WHERE timestamp < ?')).toBeUndefined();
		expect(expiryGcTable('INSERT INTO sessions (sid) VALUES (?)')).toBeUndefined();
	});

	it('lets a replica sweep but never write a session row', () => {
		expect(statementAllowedOnReplica(SWEEP)).toBe(true);
		expect(statementAllowedOnReplica('DELETE FROM sessions WHERE sid = ?')).toBe(false);
		expect(statementAllowedOnReplica('INSERT INTO sessions (sid) VALUES (?)')).toBe(false);
	});

	it('absorbs a sweep-only tally and reports everything else', () => {
		expect(authoritativeWrites(tallyWrite(emptyTally(), SWEEP, 0))).toEqual([]);
		// rows do not decide it: the same statement on an object with stale sessions still sweeps
		expect(authoritativeWrites(tallyWrite(emptyTally(), SWEEP, 12))).toEqual([]);

		const row = tallyWrite(emptyTally(), 'INSERT INTO sessions (sid, uid) VALUES (?, ?)', 1);
		expect(authoritativeWrites(row).map((entry) => entry.table)).toEqual(['sessions']);

		// a sweep is absorbed only when it is ALL of the statements against that table
		const mixed = tallyWrite(
			tallyWrite(emptyTally(), SWEEP, 0),
			'UPDATE sessions SET uid = ?',
			1
		);
		expect(authoritativeWrites(mixed).map((entry) => entry.table)).toEqual(['sessions']);

		// fail closed: `shapes` is a capped diagnostic, so its absence is no evidence at all
		const blind: WriteTally = { ...tallyWrite(emptyTally(), SWEEP, 0) };
		delete blind.shapes;
		expect(authoritativeWrites(blind).map((entry) => entry.table)).toEqual(['sessions']);
	});

	/**
	 * The pairs are a copy of the host's own cron rules, so this is what stops them drifting.
	 *
	 * `cron.ts` is not imported by `replica/policy.ts` -- it drags the cron PHP fragments onto the front
	 * worker's routing path for a five-entry list. `queue` is excluded deliberately and asserted as
	 * excluded, so losing it by accident reads as a failure rather than as the intent.
	 */
	it('sweeps exactly the tables the host cron expires, less the queue', () => {
		for (const rule of EXPIRED_ROW_RULES) {
			const column = rule.where.split(' ')[0];
			const statement = `DELETE FROM "${rule.table}" WHERE "${column}" < ?`;
			expect(expiryGcTable(statement), statement).toBe(
				rule.table === 'queue' ? undefined : rule.table
			);
		}
	});
});

describe('the generation fence', () => {
	it('allows a replica at or past the required generation', () => {
		expect(fenceAllows(7, 7)).toBe(true);
		expect(fenceAllows(8, 7)).toBe(true);
	});

	it('refuses any lag and any value that is not a finite number', () => {
		expect(fenceAllows(6, 7)).toBe(false);
		expect(fenceAllows(Number.NaN, 7)).toBe(false);
		expect(fenceAllows(7, Number.POSITIVE_INFINITY)).toBe(false);
	});
});

describe('the Drupal session row id', () => {
	it('hashes the cookie value the way Drupal does (golden vector off a deployed site)', async () => {
		expect(await drupalSessionRowId('78e094846386248b8a5685a8a2dd4568')).toBe(
			'TIkEn6fkVm-NaFDE5eDlIfIXxgfFJXI2XRRnMxjurwI'
		);
	});

	it('is url-safe and unpadded for any input', async () => {
		const id = await drupalSessionRowId('x');
		expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await drupalSessionRowId('y')).not.toBe(id);
	});
});
