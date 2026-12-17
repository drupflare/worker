/**
 * Logs one line per SQL call when `WEFT_RECORD_HOST` is set, for a conversation replay.
 *
 * Two taps share one tape per object, so the lines keep their order: the PHP bridges
 * (`cfwSqlExec`, `cfwSqlTxn`) and the object's own SQL handle, which Drupal-side code writes through
 * outside a bridge (warm-up, migrations, the MySQL and Postgres bridges). workerd has no writable
 * filesystem, so each line goes to the console under a fixed prefix. The harness that runs
 * `wrangler dev` captures stdout into the file the conversation adapter reads.
 * @module
 */

import { encode } from '@drupflare/durabledb/codec';

/** the prefix a captured line carries; the harness keeps only lines that start with it */
export const HOST_RECORD_PREFIX = 'WEFT_HOST\t';

type SqlBridge = (request: string) => string;

export interface HostTape {
	seq: number;
	/** bridge calls in flight; a statement inside one is recorded by that bridge's line */
	depth: number;
	/** one frame per open JS transaction, innermost last; a frame's lines are emitted when the outermost commits */
	frames?: Array<Array<() => void>>;
	emit: (line: string) => void;
}

const RECORDED = [
	['cfwSqlExec', 'exec'],
	['cfwSqlTxn', 'txn']
] as const;

// a read leaves the state a replay rebuilds unchanged, so only the statements that write are kept
const READ_ONLY = /^\s*(select|with|explain|pragma)\b/i;

/** the tape for one object, or undefined when the flag is unset: nothing is wrapped without one */
export function hostTape(
	env: { WEFT_RECORD_HOST?: string },
	emit: (line: string) => void = (line) => console.log(line)
): HostTape | undefined {
	if (!env.WEFT_RECORD_HOST) return undefined;
	return { seq: 0, depth: 0, emit };
}

/** Wraps the SQL bridges so each call emits one `WEFT_HOST` line. Does nothing without a tape. */
export function recordHostCalls(
	binary: Record<string, unknown>,
	tape: HostTape | undefined,
	observer: string
): void {
	if (tape === undefined) return;
	for (const [name, op] of RECORDED) {
		const inner = binary[name] as SqlBridge | undefined;
		if (typeof inner !== 'function') continue;
		binary[name] = (request: string): string => {
			const t0 = performance.now();
			tape.depth++;
			let reply: string;
			try {
				reply = inner(request);
			} finally {
				tape.depth--;
			}
			const t1 = performance.now();
			emitCall(tape, {
				observer,
				op,
				request,
				reply,
				observe: observeOf(op, request),
				t_start_ns: Math.round(t0 * 1e6),
				t_end_ns: Math.round(t1 * 1e6)
			});
			return reply;
		};
	}
}

/**
 * Holds the lines a `transactionSync` records until its outermost frame commits, so a write that
 * rolls back is not replayed. A nested transaction is a savepoint: its commit folds its lines into
 * the parent frame, and its throw drops its own frame only. Replaces `storage.transactionSync` in
 * place. Does nothing without a tape.
 */
export function recordTransactions(
	storage: { transactionSync: <T>(fn: () => T) => T },
	tape: HostTape | undefined
): void {
	if (tape === undefined) return;
	const inner = storage.transactionSync.bind(storage) as <T>(fn: () => T) => T;
	storage.transactionSync = <T>(fn: () => T): T => {
		const frames = (tape.frames ??= []);
		const frame: Array<() => void> = [];
		frames.push(frame);
		let result: T;
		try {
			result = inner(fn);
		} catch (error) {
			frames.pop();
			throw error;
		}
		frames.pop();
		const parent = frames[frames.length - 1];
		if (parent) parent.push(...frame);
		else for (const send of frame) send();
		return result;
	};
}

/**
 * Wraps the object's own SQL handle so the writes Drupal-side code runs outside a bridge are
 * recorded too. The reply is the bridge's wire shape, so the replay drives the same way. Returns
 * the handle unchanged without a tape.
 */
export function recordSqlHandle<T extends SqlStorage>(
	handle: T,
	tape: HostTape | undefined,
	observer: string
): T {
	if (tape === undefined) return handle;
	return new Proxy(handle, {
		get(target, prop) {
			if (prop === 'exec') {
				return (text: string, ...values: unknown[]) =>
					execRecorded(target, text, values, tape, observer);
			}
			// workerd host accessors reject a proxy as `this`, so the method binds to the target
			const value = Reflect.get(target, prop);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
}

function execRecorded(
	sql: SqlStorage,
	text: string,
	values: unknown[],
	tape: HostTape,
	observer: string
): SqlStorageCursor<Row> {
	if (tape.depth > 0 || READ_ONLY.test(text)) return sql.exec<Row>(text, ...values);
	const t0 = performance.now();
	const cursor = sql.exec<Row>(text, ...values);
	const raw = Array.from(cursor.raw());
	const names = cursor.columnNames;
	const rows = raw.map(
		(row) => Object.fromEntries(names.map((name, i) => [name, row[i]])) as Row
	);
	const reply = {
		ok: true,
		rows,
		rowsRead: cursor.rowsRead,
		rowsWritten: cursor.rowsWritten,
		lastInsertRowid: scalar(sql, 'SELECT last_insert_rowid() AS v'),
		changes: scalar(sql, 'SELECT changes() AS v')
	};
	const t1 = performance.now();
	emitCall(tape, {
		observer,
		op: 'exec',
		request: JSON.stringify(encode({ sql: text, params: values })),
		reply: JSON.stringify(encode(reply)),
		observe: ['full'],
		source: 'host',
		t_start_ns: Math.round(t0 * 1e6),
		t_end_ns: Math.round(t1 * 1e6)
	});
	return servedCursor(cursor, rows, raw);
}

type Row = Record<string, SqlStorageValue>;

function scalar(sql: SqlStorage, query: string): number {
	return sql.exec<{ v: number }>(query).toArray()[0]?.v ?? 0;
}

/** the cursor a caller gets back: the rows the recorder already read, so nothing is read twice */
function servedCursor(
	cursor: SqlStorageCursor<Row>,
	rows: Row[],
	raw: SqlStorageValue[][]
): SqlStorageCursor<Row> {
	return {
		columnNames: cursor.columnNames,
		rowsRead: cursor.rowsRead,
		rowsWritten: cursor.rowsWritten,
		toArray: () => rows.slice(),
		one() {
			if (rows.length !== 1) {
				throw new Error(`expected exactly one row, got ${rows.length}`);
			}
			return rows[0]!;
		},
		raw: () => raw.values(),
		[Symbol.iterator]: () => rows.values()
	} as unknown as SqlStorageCursor<Row>;
}

function emitCall(
	tape: HostTape,
	call: {
		observer: string;
		op: 'exec' | 'txn';
		request: string;
		reply: string;
		observe: 'full'[];
		source?: 'host';
		t_start_ns: number;
		t_end_ns: number;
	}
): void {
	const send = () =>
		tape.emit(
			HOST_RECORD_PREFIX + JSON.stringify({ seq: tape.seq++, ...call, depends_on: [] })
		);
	const frame = tape.frames?.[tape.frames.length - 1];
	if (frame) frame.push(send);
	else send();
}

/** one `full` read mode per statement the call carries, as the conversation adapter expects */
function observeOf(op: 'exec' | 'txn', request: string): 'full'[] {
	let statements = 1;
	if (op === 'txn') {
		try {
			const parsed = JSON.parse(request) as { statements?: unknown[]; read?: unknown };
			statements = (parsed.statements?.length ?? 0) + (parsed.read ? 1 : 0);
		} catch {
			statements = 1;
		}
	}
	return Array.from({ length: Math.max(statements, 1) }, () => 'full' as const);
}
