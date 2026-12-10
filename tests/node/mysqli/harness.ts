import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	executeMysql,
	type ExecOptions,
	type MysqlReply,
	type SqlRun
} from '../../../src/db/sql/exec';
import { splitStatements } from '../../../src/db/sql/lexer';
import { createState, type MysqlState } from '../../../src/db/sql/translate';

/**
 * Runs `cases.php` once against native mysqli on a pinned MySQL, and once against the shim with
 * the bridge answered by the worker's translator over SQLite. The two outputs are compared case by
 * case. The bridge's constants are copied from `src/do/mysql-bridge.ts`, which imports the Durable
 * Object runtime and cannot load under node.
 */

const HERE = import.meta.dirname;
const CASES = resolve(HERE, 'cases.php');
const PRELUDE = resolve(HERE, 'prelude.php');
/** the same values as MYSQL_SERVER_VERSION and BRIDGE_SQL_MODE in src/do/mysql-bridge.ts */
const SERVER_VERSION = '8.0.17-drupflare';
const SQL_MODE = 'NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const SHIM_CLASS = 'Drupal\\drupflare\\Shim\\Mysqli\\Connection';

/** one case's outcome: its name, "ok" or "error", then the value or the errno and SQLSTATE */
export type Row = [string, 'ok' | 'error', unknown, string?];

/** the connection a run uses; the shim ignores it and the native side needs it */
export type Target = {
	host: string;
	port: number;
	user: string;
	password: string;
	database: string;
};

/** a case where the two outputs disagree, with both sides as they were printed */
export type Diff = { name: string; native: Row | undefined; shim: Row | undefined };

const parse = (out: string): Row[] =>
	out
		.split('\n')
		.filter((l) => l.startsWith('['))
		.map((l) => JSON.parse(l) as Row);

/**
 * Runs php with `argv` (a script path first when there is one). The host php, or the image named by
 * `MYSQLI_NATIVE_IMAGE` on the host network, for a PHP that has mysqli where the host's does not.
 */
export function nativePhp(argv: string[], options: SpawnSyncOptions = {}) {
	const image = process.env.MYSQLI_NATIVE_IMAGE;
	if (image === undefined) return spawnSync('php', ['-n', ...argv], options);
	const inImage = argv.map((a) =>
		a.startsWith(`${HERE}/`) ? `/w/${a.slice(HERE.length + 1)}` : a
	);
	return spawnSync(
		'docker',
		['run', '--rm', '--network', 'host', '-v', `${HERE}:/w:ro`, image, 'php', ...inImage],
		options
	);
}

/** the native run: the same script on the mysqli that PHP builds in */
export function runNative(t: Target, script = CASES): Row[] {
	const run = nativePhp(
		[script, 'native', 'mysqli', t.host, String(t.port), t.user, t.password, t.database],
		{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
	);
	if (run.status !== 0) throw new Error(`native run failed: ${String(run.stderr).slice(0, 600)}`);
	return parse(String(run.stdout));
}

/** a bridge that runs the translator over an in-memory SQLite, per request */
function bridgeOver(state: MysqlState, db: DatabaseSync) {
	const run: SqlRun = (sql, ...params) => {
		const stmt = db.prepare(sql);
		const columns = stmt.columns().map((c) => c.name);
		if (columns.length === 0) {
			const info = stmt.run(...(params as never[]));
			return {
				columnNames: columns,
				raw: () => ({ toArray: () => [] }),
				rowsRead: 0,
				rowsWritten: Number(info.changes)
			};
		}
		stmt.setReturnArrays(true);
		const rows = stmt.all(...(params as never[])) as unknown as unknown[][];
		return {
			columnNames: columns,
			raw: () => ({ toArray: () => rows }),
			rowsRead: rows.length,
			rowsWritten: 0
		};
	};
	const atomic = <T>(fn: () => T): T => {
		db.exec('SAVEPOINT cfw');
		try {
			const out = fn();
			db.exec('RELEASE cfw');
			return out;
		} catch (e) {
			db.exec('ROLLBACK TO cfw');
			db.exec('RELEASE cfw');
			throw e;
		}
	};
	const options = (params?: unknown[]): ExecOptions => ({
		atomic,
		owner: 0,
		params: params as ExecOptions['params']
	});
	return (args: { sql: string; params?: unknown[]; multi?: boolean }): MysqlReply => {
		if (args.multi === true) {
			const replies: MysqlReply[] = [];
			for (const statement of splitStatements(args.sql)) {
				const reply = executeMysql(statement, run, state, options());
				replies.push(reply);
				if (!reply.ok) break;
			}
			return { ok: true, kind: 'multi', replies } as unknown as MysqlReply;
		}
		return executeMysql(args.sql, run, state, options(args.params));
	};
}

/** the shim run: the same script, its host calls answered by `bridgeOver` */
export async function runShim(t: Target, src: string, script = CASES): Promise<Row[]> {
	const db = new DatabaseSync(':memory:');
	const state = createState({ serverVersion: SERVER_VERSION, sqlMode: SQL_MODE });
	const answer = bridgeOver(state, db);
	const child = spawn(
		'php',
		[
			'-n',
			'-d',
			`auto_prepend_file=${PRELUDE}`,
			script,
			'shim',
			SHIM_CLASS,
			t.host,
			String(t.port),
			t.user,
			t.password,
			t.database
		],
		{
			env: { ...process.env, DRUPFLARE_SRC: src },
			stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']
		}
	);
	const requests = child.stdio[3] as NodeJS.ReadableStream;
	const replies = child.stdio[4] as NodeJS.WritableStream;
	let pending = '';
	requests.setEncoding('utf8');
	requests.on('data', (chunk: string) => {
		pending += chunk;
		let at = pending.indexOf('\n');
		while (at >= 0) {
			const line = pending.slice(0, at);
			pending = pending.slice(at + 1);
			const { args } = JSON.parse(line) as { args: Parameters<typeof answer>[0] };
			replies.write(`${JSON.stringify(answer(args))}\n`);
			at = pending.indexOf('\n');
		}
	});
	let out = '';
	let err = '';
	const stdout = child.stdout as NodeJS.ReadableStream;
	const stderr = child.stderr as NodeJS.ReadableStream;
	stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
	stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
	const code = await new Promise<number | null>((ok) => child.on('close', ok));
	db.close();
	if (code !== 0) throw new Error(`shim run failed: ${err.slice(0, 600)}`);
	return parse(out);
}

/** the cases whose two outcomes differ; a case missing from one side is a difference too */
export function compare(native: Row[], shim: Row[]): Diff[] {
	const diffs: Diff[] = [];
	const n = Math.max(native.length, shim.length);
	for (let i = 0; i < n; i++) {
		const a = native[i];
		const b = shim[i];
		if (a === undefined || b === undefined || JSON.stringify(a) !== JSON.stringify(b)) {
			diffs.push({ name: a?.[0] ?? b?.[0] ?? `#${i}`, native: a, shim: b });
		}
	}
	return diffs;
}
