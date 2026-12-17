import { describe, expect, it } from 'vitest';
import {
	HOST_RECORD_PREFIX,
	hostTape,
	recordHostCalls,
	recordSqlHandle,
	recordTransactions
} from '../../../src/ops/host-record';

type Row = Record<string, unknown>;

/** a stand-in for ctx.storage.sql: an INSERT moves the rowid and changes counters, a SELECT reads */
function fakeSql(): SqlStorage {
	const counters = { rowid: 0, changes: 0 };
	const cursor = (rows: Row[], rowsWritten: number) => ({
		columnNames: Object.keys(rows[0] ?? {}),
		rowsRead: rows.length,
		rowsWritten,
		toArray: () => rows,
		raw: () => rows.map((row) => Object.values(row)).values()
	});
	return {
		exec(text: string) {
			if (/last_insert_rowid/.test(text)) return cursor([{ v: counters.rowid }], 0);
			if (/changes\(\)/.test(text)) return cursor([{ v: counters.changes }], 0);
			if (/^\s*insert/i.test(text)) {
				counters.rowid = 9;
				counters.changes = 1;
				return cursor([], 1);
			}
			return cursor([{ n: 1 }], 0);
		}
	} as unknown as SqlStorage;
}

function parseLines(lines: string[]): Row[] {
	return lines.map((line) => JSON.parse(line.slice(HOST_RECORD_PREFIX.length)) as Row);
}

/** the first bound parameter of each recorded statement, in tape order */
function paramsOf(lines: string[]): unknown[] {
	return parseLines(lines).map(
		(row) => (JSON.parse(row['request'] as string) as { params: unknown[] }).params[0]
	);
}

describe('recordHostCalls', () => {
	it('logs one line per SQL call and leaves the bridge alone when the flag is unset', () => {
		const reply = '{"ok":true,"rows":[]}';
		const exec = (_request: string) => reply;
		const unset = { cfwSqlExec: exec };
		recordHostCalls(unset, hostTape({}), 'site');
		expect(unset.cfwSqlExec).toBe(exec);

		const lines: string[] = [];
		const set = { cfwSqlExec: exec };
		const request = '{"sql":"SELECT 1","params":[]}';
		recordHostCalls(
			set,
			hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line)),
			'site'
		);
		expect(set.cfwSqlExec(request)).toBe(reply);
		expect(lines).toHaveLength(1);
		const [line] = lines as [string];
		expect(line.startsWith(HOST_RECORD_PREFIX)).toBe(true);
		const row = JSON.parse(line.slice(HOST_RECORD_PREFIX.length));
		expect(row).toMatchObject({
			seq: 0,
			observer: 'site',
			op: 'exec',
			request,
			reply,
			observe: ['full'],
			depends_on: []
		});
		expect(row.t_end_ns).toBeGreaterThanOrEqual(row.t_start_ns);
	});
});

describe('recordSqlHandle', () => {
	it('records a write the object runs itself, in order between two bridge calls', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const binary: Record<string, unknown> = { cfwSqlExec: () => '{"ok":true}' };
		recordHostCalls(binary, tape, 'site');
		const bridge = binary['cfwSqlExec'] as (request: string) => string;

		bridge('{"sql":"SELECT 1","params":[]}');
		const inserted = sql.exec('INSERT INTO cache (k) VALUES (?)', 'a').toArray();
		expect(inserted).toEqual([]);
		expect(sql.exec('SELECT n FROM cache').toArray()).toEqual([{ n: 1 }]);
		bridge('{"sql":"SELECT 2","params":[]}');

		const rows = parseLines(lines);
		expect(rows.map((row) => row['seq'])).toEqual([0, 1, 2]);
		expect(rows.map((row) => row['observer'])).toEqual(['site', 'site', 'site']);
		expect(JSON.parse(rows[1]!['request'] as string)).toEqual({
			sql: 'INSERT INTO cache (k) VALUES (?)',
			params: ['a']
		});
		expect(JSON.parse(rows[1]!['reply'] as string)).toMatchObject({
			ok: true,
			rows: [],
			rowsWritten: 1,
			lastInsertRowid: 9,
			changes: 1
		});
	});

	it('tags the lines the object runs itself with source host and leaves bridge lines untagged', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const binary: Record<string, unknown> = { cfwSqlExec: () => '{"ok":true}' };
		recordHostCalls(binary, tape, 'site');

		(binary['cfwSqlExec'] as (request: string) => string)('{"sql":"SELECT 1","params":[]}');
		sql.exec('INSERT INTO cache (k) VALUES (?)', 'a');

		const rows = parseLines(lines);
		expect(rows[0]).not.toHaveProperty('source');
		expect(rows[1]!['source']).toBe('host');
	});

	it('does not record a statement that runs inside a bridge call twice', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const binary: Record<string, unknown> = {
			cfwSqlExec: () => {
				sql.exec('UPDATE cache SET k = ?', 'b');
				return '{"ok":true}';
			}
		};
		recordHostCalls(binary, tape, 'site');
		(binary['cfwSqlExec'] as (request: string) => string)('{"sql":"UPDATE cache SET k = ?"}');

		const rows = parseLines(lines);
		expect(rows).toHaveLength(1);
		expect(rows[0]!['request']).toBe('{"sql":"UPDATE cache SET k = ?"}');
	});

	it('drops the writes of a transactionSync that throws and keeps the ones that commit', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const storage = { transactionSync: <T>(fn: () => T): T => fn() };
		recordTransactions(storage, tape);
		expect(() =>
			storage.transactionSync(() => {
				sql.exec('INSERT INTO cache (k) VALUES (?)', 'a');
				throw new Error('rolled back');
			})
		).toThrow('rolled back');
		storage.transactionSync(() => sql.exec('INSERT INTO cache (k) VALUES (?)', 'b'));

		const rows = parseLines(lines);
		expect(rows).toHaveLength(1);
		expect(rows[0]!['seq']).toBe(0);
		expect(JSON.parse(rows[0]!['request'] as string)).toEqual({
			sql: 'INSERT INTO cache (k) VALUES (?)',
			params: ['b']
		});
	});

	it('keeps the outer frame writes around a nested commit, in order', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const storage = { transactionSync: <T>(fn: () => T): T => fn() };
		recordTransactions(storage, tape);
		storage.transactionSync(() => {
			sql.exec('INSERT INTO cache (k) VALUES (?)', 'A');
			storage.transactionSync(() => sql.exec('INSERT INTO cache (k) VALUES (?)', 'B'));
			sql.exec('INSERT INTO cache (k) VALUES (?)', 'C');
		});

		expect(paramsOf(lines)).toEqual(['A', 'B', 'C']);
		expect(parseLines(lines).map((row) => row['seq'])).toEqual([0, 1, 2]);
	});

	it('drops an inner commit when the outer frame throws', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const storage = { transactionSync: <T>(fn: () => T): T => fn() };
		recordTransactions(storage, tape);
		expect(() =>
			storage.transactionSync(() => {
				storage.transactionSync(() => sql.exec('INSERT INTO cache (k) VALUES (?)', 'B'));
				throw new Error('outer rolled back');
			})
		).toThrow('outer rolled back');

		expect(lines).toEqual([]);
	});

	it('drops only the inner frame when it throws and the outer frame commits', () => {
		const lines: string[] = [];
		const tape = hostTape({ WEFT_RECORD_HOST: '1' }, (line) => lines.push(line));
		const sql = recordSqlHandle(fakeSql(), tape, 'site');
		const storage = { transactionSync: <T>(fn: () => T): T => fn() };
		recordTransactions(storage, tape);
		storage.transactionSync(() => {
			sql.exec('INSERT INTO cache (k) VALUES (?)', 'A');
			try {
				storage.transactionSync(() => {
					sql.exec('INSERT INTO cache (k) VALUES (?)', 'B');
					throw new Error('inner rolled back');
				});
			} catch {
				// the inner frame is gone; the outer frame goes on
			}
			sql.exec('INSERT INTO cache (k) VALUES (?)', 'C');
		});

		expect(paramsOf(lines)).toEqual(['A', 'C']);
	});

	it('returns the handle itself and installs nothing when the flag is unset', () => {
		expect(hostTape({})).toBeUndefined();
		const handle = fakeSql();
		expect(recordSqlHandle(handle, undefined, 'site')).toBe(handle);
	});
});
