import { BindRefusal, bindParams, type Bound } from './bind';
import { parseCreateTable } from './ddl';
import {
	translate,
	type DatabaseState,
	type LockedTable,
	type MysqlState,
	type Plan,
	type Step,
	type TransactionState,
	type Translation
} from './translate';
import { columnTypes } from './types';

/**
 * What one statement returns, in the shape of `ctx.storage.sql.exec`'s cursor.
 *
 * `raw()` yields positional rows, so a join with two columns of one name keeps both. The counters
 * are final once the rows are read. A Durable Object's `SqlStorageCursor` satisfies this as is.
 */
export interface SqlCursor {
	readonly columnNames: string[];
	raw(): { toArray(): unknown[][] };
	readonly rowsRead: number;
	readonly rowsWritten: number;
}

/** runs one SQLite statement with positional (or numbered) bindings, like `ctx.storage.sql.exec` */
export type SqlRun = (sql: string, ...params: unknown[]) => SqlCursor;

/** the reply the bridge contract names, plus the row meters of the statements that ran */
export type MysqlReply =
	| {
			ok: true;
			kind: 'rows';
			columns: string[];
			rows: unknown[][];
			/** the MySQL field type of each column, as `columnTypes` names it */
			types?: string[];
			rowsRead?: number;
			rowsWritten?: number;
	  }
	| {
			ok: true;
			kind: 'write';
			affected: number;
			insertId: number;
			rowsRead?: number;
			rowsWritten?: number;
	  }
	| { ok: true; kind: 'none'; rowsRead?: number; rowsWritten?: number }
	/** the replies of a multi-statement text, in order; the last one is the first failure, if any */
	| { ok: true; kind: 'multi'; replies: MysqlReply[]; rowsRead?: number; rowsWritten?: number }
	| { ok: false; errno: number; sqlstate: string; error: string; refused?: string };

/** how a host runs several statements as one unit; a Durable Object passes `transactionSync` */
export interface ExecOptions {
	atomic?: <T>(fn: () => T) => T;
	/** the request the statement runs for; 0 when the host opens none */
	owner?: number;
	/** how long a LOCK TABLES may be held before the next statement on the database ends it */
	lockLeaseMs?: number;
	/** the clock, in milliseconds, that lock leases are read against */
	now?: number;
	/** the values for the statement's `?` placeholders, in order; absent when the statement binds none */
	params?: readonly Bound[];
}

/** the lease a LOCK TABLES held across a park gets when the host names none */
export const LOCK_LEASE_MS = 60_000;

/**
 * The most writes one transaction holds. Each write after the first is answered by replaying the
 * held ones inside a host transaction that is then rolled back, so the cost of a transaction of n
 * writes grows with n squared; past this a write is refused by name instead of billing the rows.
 */
export const TX_BUFFER_MAX = 100;

/** statements longer than this are never cached, because their literals are user data */
export const CACHE_MAX_SQL = 512;

/** the most translations one database state keeps */
export const CACHE_MAX_ENTRIES = 256;

const META_TABLE = 'cfw_mysql_schema';

/** loads the stored MySQL definitions into the catalog once per database state */
export function ensureCatalog(run: SqlRun, state: MysqlState): void {
	const db = state.db;
	if (db.loaded) return;
	try {
		const cursor = run(`SELECT name, ddl FROM ${META_TABLE}`);
		for (const [, ddl] of cursor.raw().toArray()) {
			try {
				const { schema } = parseCreateTable(String(ddl));
				db.catalog.set(schema.name.toLowerCase(), schema);
			} catch {
				/* a stored definition that no longer parses is skipped, not fatal */
			}
		}
	} catch {
		/* no table yet means no MySQL table has been created */
	}
	db.loaded = true;
	db.epoch++;
}

function lookup(sql: string, state: MysqlState): Translation {
	const db = state.db;
	const hit = db.cache.get(sql);
	if (hit !== undefined && hit.epoch === db.epoch && hit.mode === state.sqlMode) {
		db.cache.delete(sql);
		db.cache.set(sql, hit);
		db.stats.hits++;
		return hit.translation;
	}
	db.stats.misses++;
	const translation = translate(sql, state);
	if (sql.length <= CACHE_MAX_SQL && translation.plan.kind !== 'local') {
		db.cache.delete(sql);
		db.cache.set(sql, { epoch: db.epoch, mode: state.sqlMode, translation });
		if (db.cache.size > CACHE_MAX_ENTRIES) {
			const oldest = db.cache.keys().next().value;
			if (oldest !== undefined) db.cache.delete(oldest);
		}
	}
	return translation;
}

/** the MySQL error WordPress would see for a SQLite failure */
export function mapSqliteError(message: string, state: MysqlState, sql = ''): ErrorReply {
	const db = state.database;
	const fail = (errno: number, sqlstate: string, error: string, refused?: string): ErrorReply =>
		refused === undefined
			? { ok: false, errno, sqlstate, error }
			: { ok: false, errno, sqlstate, error, refused };
	let m = /no such table: (?:main\.)?(\S+)/.exec(message);
	if (m !== null && /^\s*DROP\s+TABLE/i.test(sql)) {
		return fail(1051, '42S02', `Unknown table '${db}.${m[1]}'`);
	}
	if (m !== null) return fail(1146, '42S02', `Table '${db}.${m[1]}' doesn't exist`);
	m = /no such column: (\S+)/.exec(message) ?? /has no column named (\S+)/.exec(message);
	if (m !== null) return fail(1054, '42S22', `Unknown column '${m[1]}' in 'field list'`);
	m = /ambiguous column name: (\S+)/.exec(message);
	if (m !== null) return fail(1052, '23000', `Column '${m[1]}' in field list is ambiguous`);
	m = /UNIQUE constraint failed: (\S+)/.exec(message);
	if (m !== null) return fail(1062, '23000', `Duplicate entry for key '${m[1]}'`);
	m = /NOT NULL constraint failed: (?:\S+\.)?(\S+)/.exec(message);
	if (m !== null) return fail(1048, '23000', `Column '${m[1]}' cannot be null`);
	m = /table (\S+) already exists/.exec(message);
	if (m !== null) return fail(1050, '42S01', `Table '${m[1]}' already exists`);
	m = /no such function: (\S+)/.exec(message);
	if (m !== null) return fail(1305, '42000', `FUNCTION ${db}.${m[1]} does not exist`);
	if (/values were supplied|columns but|\d+ values for \d+ columns/.test(message)) {
		return fail(1136, '21S01', "Column count doesn't match value count at row 1");
	}
	if (/LIKE or GLOB pattern too complex/.test(message)) {
		return fail(1235, '42000', 'a LIKE pattern over 50 bytes', 'like-pattern-too-long');
	}
	if (/too many SQL variables/.test(message)) {
		return fail(1235, '42000', 'too many bound values', 'statement-too-large');
	}
	if (/too long|TOOBIG/i.test(message)) {
		return fail(1153, '08S01', 'statement over the byte limit', 'statement-too-large');
	}
	if (/syntax error|incomplete input|unrecognized token/.test(message)) {
		return fail(1064, '42000', `You have an error in your SQL syntax; ${message}`);
	}
	return fail(1105, 'HY000', `Unknown error: ${message}`);
}

interface Meters {
	read: number;
	written: number;
}

function runStep(run: SqlRun, step: Step, meters: Meters): unknown[][] {
	const cursor = run(step.sql, ...step.params);
	const rows = cursor.raw().toArray();
	meters.read += cursor.rowsRead;
	meters.written += cursor.rowsWritten;
	return rows;
}

function tail(meters: Meters): { rowsRead: number; rowsWritten: number } {
	return { rowsRead: meters.read, rowsWritten: meters.written };
}

function apply(plan: Plan, run: SqlRun, state: MysqlState, options: ExecOptions): MysqlReply {
	const meters: Meters = { read: 0, written: 0 };
	switch (plan.kind) {
		case 'transaction':
		case 'lock':
			throw new Error(`${plan.kind} is handled before apply()`);
		case 'error':
			return plan.refused === undefined
				? { ok: false, errno: plan.errno, sqlstate: plan.sqlstate, error: plan.message }
				: {
						ok: false,
						errno: plan.errno,
						sqlstate: plan.sqlstate,
						error: plan.message,
						refused: plan.refused
					};
		case 'local': {
			const e = plan.effect;
			if (e !== undefined) {
				if (e.sqlMode !== undefined) state.sqlMode = e.sqlMode;
				if (e.charset !== undefined) state.charset = e.charset;
				if (e.collation !== undefined) state.collation = e.collation;
				if (e.resetFoundRows === true) state.foundRows = undefined;
			}
			if (plan.result === undefined) return { ok: true, kind: 'none' };
			return { ok: true, kind: 'rows', columns: plan.result.columns, rows: plan.result.rows };
		}
		case 'found-rows': {
			const found = state.foundRows;
			let n = 0;
			if (found !== undefined && 'count' in found) n = found.count;
			else if (found !== undefined) {
				const rows = runStep(run, found.countStep, meters);
				n = Number((rows[0] as unknown[] | undefined)?.[0] ?? 0);
			}
			state.foundRows = { count: 1 };
			return {
				ok: true,
				kind: 'rows',
				columns: ['FOUND_ROWS()'],
				rows: [[n]],
				...tail(meters)
			};
		}
		case 'read': {
			const cursor = run(plan.step.sql, ...plan.step.params);
			const columns = [...cursor.columnNames];
			const rows = cursor.raw().toArray();
			meters.read += cursor.rowsRead;
			meters.written += cursor.rowsWritten;
			if (plan.calc !== undefined && 'countStep' in plan.calc) {
				state.foundRows = { countStep: plan.calc.countStep };
			} else if (plan.countStep !== undefined && rows.length === 0) {
				state.foundRows = { countStep: plan.countStep };
			} else {
				// without SQL_CALC_FOUND_ROWS MySQL counts the rows skipped by the offset too
				state.foundRows = { count: (plan.offset ?? 0) + rows.length };
			}
			return { ok: true, kind: 'rows', columns, rows, ...tail(meters) };
		}
		case 'write': {
			let existing: unknown[] = [];
			let sourceRows = plan.rows;
			if (plan.odku !== undefined) {
				existing = runStep(run, plan.odku.probe, meters).map((r) => r[0]);
				// a per-row probe answers once for each source row, null where the row is new
				if (plan.odku.perRow === true) {
					sourceRows = existing.length;
					existing = existing.filter((id) => id !== null);
				}
			}
			for (const step of plan.steps) runStep(run, step, meters);
			const meta = runStep(
				run,
				{ sql: 'SELECT last_insert_rowid(), changes()', params: [] },
				meters
			);
			const lastId = Number(meta[0]?.[0] ?? 0);
			const changes = Number(meta[0]?.[1] ?? 0);
			if (plan.odku !== undefined) {
				const inserted = Math.max(sourceRows - existing.length, 0);
				const updated = Math.max(changes - inserted, 0);
				let insertId = 0;
				if (plan.insertId !== 'none') {
					if (inserted > 0)
						insertId = plan.insertId === 'generated' ? lastId - (inserted - 1) : lastId;
					else if (updated > 0) insertId = Number(existing[existing.length - 1] ?? 0);
				}
				return {
					ok: true,
					kind: 'write',
					affected: inserted + 2 * updated,
					insertId,
					...tail(meters)
				};
			}
			let insertId = 0;
			if (changes > 0 && plan.insertId === 'generated') insertId = lastId - (changes - 1);
			else if (changes > 0 && plan.insertId === 'explicit') insertId = lastId;
			return { ok: true, kind: 'write', affected: changes, insertId, ...tail(meters) };
		}
		case 'ddl': {
			const body = () => {
				for (const step of plan.steps) runStep(run, step, meters);
			};
			if (options.atomic !== undefined) options.atomic(body);
			else body();
			const db = state.db;
			const e = plan.effect;
			if (e.catalogSet !== undefined) {
				const key = e.catalogSet.name.toLowerCase();
				// a table that already existed only got here through IF NOT EXISTS and keeps its definition
				if (!db.catalog.has(key)) db.catalog.set(key, e.catalogSet);
			}
			if (e.catalogReplace !== undefined) {
				db.catalog.set(e.catalogReplace.name.toLowerCase(), e.catalogReplace);
			}
			for (const name of e.catalogDrop ?? []) db.catalog.delete(name);
			db.epoch++;
			return { ok: true, kind: 'none', ...tail(meters) };
		}
	}
}

type ErrorReply = Extract<MysqlReply, { ok: false }>;

const refusal = (refused: string, error: string): ErrorReply => ({
	ok: false,
	errno: 1235,
	sqlstate: '42000',
	error,
	refused
});

/** thrown to roll a speculative run back; carries what the run answered */
class Speculated {
	constructor(readonly reply: MysqlReply) {}
}

/** runs fn inside a host transaction and rolls it back, keeping only the reply */
function speculate(atomic: NonNullable<ExecOptions['atomic']>, fn: () => MysqlReply): MysqlReply {
	try {
		atomic(() => {
			throw new Speculated(fn());
		});
	} catch (e) {
		if (e instanceof Speculated) return e.reply;
		throw e;
	}
	throw new Error('a speculative run returned without throwing');
}

/** adds the rows a replay spent to the reply of the statement that needed it */
function addMeters(reply: MysqlReply, extra: Meters): MysqlReply {
	if (!reply.ok || reply.kind === 'multi') return reply;
	return {
		...reply,
		rowsRead: (reply.rowsRead ?? 0) + extra.read,
		rowsWritten: (reply.rowsWritten ?? 0) + extra.written
	};
}

function replay(state: MysqlState, run: SqlRun, meters: Meters): void {
	for (const steps of state.tx?.writes ?? [])
		for (const step of steps) runStep(run, step, meters);
}

/** applies the held writes in one host transaction and ends the transaction */
function commit(run: SqlRun, state: MysqlState, options: ExecOptions): MysqlReply {
	const meters: Meters = { read: 0, written: 0 };
	const tx = state.tx;
	state.tx = undefined;
	if (tx === undefined || tx.writes.length === 0) return { ok: true, kind: 'none' };
	const body = () => {
		for (const steps of tx.writes) for (const step of steps) runStep(run, step, meters);
	};
	(options.atomic as NonNullable<ExecOptions['atomic']>)(body);
	return { ok: true, kind: 'none', ...tail(meters) };
}

function transaction(
	plan: Extract<Plan, { kind: 'transaction' }>,
	run: SqlRun,
	state: MysqlState,
	options: ExecOptions
): MysqlReply {
	const none: MysqlReply = { ok: true, kind: 'none' };
	switch (plan.op) {
		case 'begin': {
			if (options.atomic === undefined) {
				return refusal(
					'transaction',
					'this host cannot run a transaction: it passes no atomic runner'
				);
			}
			const owner = options.owner ?? 0;
			const done = commit(run, state, options);
			state.db.locks.delete(owner);
			state.tx = { owner, writes: [], savepoints: [], readOnly: plan.readOnly === true };
			return done;
		}
		case 'commit':
			return commit(run, state, options);
		case 'rollback':
			state.tx = undefined;
			return none;
		case 'savepoint': {
			const tx = state.tx;
			if (tx === undefined) return none;
			tx.savepoints = tx.savepoints.filter((s) => s.name !== plan.name);
			tx.savepoints.push({ name: plan.name as string, at: tx.writes.length });
			return none;
		}
		case 'release':
		case 'rollback-to': {
			const tx = state.tx;
			const at = tx?.savepoints.findIndex((s) => s.name === plan.name) ?? -1;
			if (tx === undefined || at < 0) {
				return {
					ok: false,
					errno: 1305,
					sqlstate: '42000',
					error: `SAVEPOINT ${plan.name} does not exist`
				};
			}
			if (plan.op === 'release') {
				tx.savepoints.length = at;
			} else {
				tx.writes.length = (tx.savepoints[at] as { at: number }).at;
				tx.savepoints.length = at + 1;
			}
			return none;
		}
	}
}

function lock(
	plan: Extract<Plan, { kind: 'lock' }>,
	run: SqlRun,
	state: MysqlState,
	options: ExecOptions
): MysqlReply {
	const owner = options.owner ?? 0;
	if (plan.op === 'lock') {
		const clash = conflictingLock(state.db, owner, plan.tables);
		if (clash !== undefined) return busy(`table ${clash} is locked by another request`);
		const done = commit(run, state, options);
		state.db.locks.set(owner, { tables: plan.tables, since: options.now ?? Date.now() });
		return done;
	}
	if (!state.db.locks.delete(owner)) return { ok: true, kind: 'none' };
	return commit(run, state, options);
}

/** the MySQL lock-wait error, which a refused statement answers with */
const busy = (error: string): ErrorReply => ({
	ok: false,
	errno: 1205,
	sqlstate: 'HY000',
	error: `Lock wait timeout exceeded; ${error}`
});

/** the first table another request holds a lock on that this request's LOCK TABLES would conflict with */
function conflictingLock(
	db: DatabaseState,
	owner: number,
	wanted: LockedTable[]
): string | undefined {
	for (const [holder, held] of db.locks) {
		if (holder === owner) continue;
		for (const want of wanted)
			for (const have of held.tables)
				if (have.name === want.name && (want.mode === 'WRITE' || have.mode === 'WRITE'))
					return want.name;
	}
	return undefined;
}

/**
 * The coarse rule: while another request holds a WRITE lock, or has a transaction open, a statement
 * from this request is refused. Names the table or the transaction, for the error text.
 */
function foreignHold(state: MysqlState, owner: number): string | undefined {
	for (const [holder, held] of state.db.locks) {
		if (holder === owner) continue;
		const write = held.tables.find((t) => t.mode === 'WRITE');
		if (write !== undefined) return `table ${write.name} is write-locked by another request`;
	}
	if (state.tx !== undefined && state.tx.owner !== owner)
		return 'a transaction is open on another request';
	return undefined;
}

/** what `owner` holds on this database that a continuation cut cannot carry; a cut refuses while it is held */
export function heldBy(
	db: DatabaseState,
	tx: TransactionState | undefined,
	owner: number
): 'lock-held' | 'tx-held' | undefined {
	if (db.locks.has(owner)) return 'lock-held';
	if (tx?.owner === owner) return 'tx-held';
	return undefined;
}

/** drops the locks whose lease ran out, so a request that parked and never came back frees its tables */
function sweepLocks(db: DatabaseState, now: number, leaseMs: number): void {
	for (const [holder, held] of db.locks) if (now - held.since > leaseMs) db.locks.delete(holder);
}

function perform(plan: Plan, run: SqlRun, state: MysqlState, options: ExecOptions): MysqlReply {
	if (plan.kind === 'transaction') return transaction(plan, run, state, options);
	if (plan.kind === 'lock') return lock(plan, run, state, options);
	const tx = state.tx;
	if (tx === undefined) return apply(plan, run, state, options);
	const atomic = options.atomic as NonNullable<ExecOptions['atomic']>;
	if (plan.kind === 'ddl') {
		// DDL ends the transaction first, as MySQL does
		commit(run, state, options);
		return apply(plan, run, state, options);
	}
	const held = tx.writes.length > 0;
	const body = () => {
		const meters: Meters = { read: 0, written: 0 };
		if (held) replay(state, run, meters);
		return addMeters(apply(plan, run, state, options), meters);
	};
	if (plan.kind === 'write') {
		if (tx.readOnly) {
			return {
				ok: false,
				errno: 1792,
				sqlstate: '25006',
				error: 'Cannot execute statement in a READ ONLY transaction.'
			};
		}
		if (tx.writes.length >= TX_BUFFER_MAX) {
			return refusal(
				'transaction-too-large',
				`a transaction holds at most ${TX_BUFFER_MAX} writes`
			);
		}
		const reply = speculate(atomic, body);
		if (reply.ok) tx.writes.push(plan.steps);
		return reply;
	}
	if (plan.kind === 'read' || plan.kind === 'found-rows') {
		return held ? speculate(atomic, body) : apply(plan, run, state, options);
	}
	return apply(plan, run, state, options);
}

/**
 * Runs one MySQL statement over SQLite and answers in the bridge contract's shape.
 *
 * It translates (through a bounded per-database cache), runs the SQLite statements in order,
 * and maps a SQLite failure to the MySQL number WordPress tests for. A statement the translator
 * refuses comes back as `{ ok: false, refused }`, never as an empty success.
 */
export function executeMysql(
	mysqlSql: string,
	run: SqlRun,
	state: MysqlState,
	options: ExecOptions = {}
): MysqlReply {
	try {
		const owner = options.owner ?? 0;
		const now = options.now ?? Date.now();
		sweepLocks(state.db, now, options.lockLeaseMs ?? LOCK_LEASE_MS);
		const held = foreignHold(state, owner);
		if (held !== undefined) return busy(held);
		ensureCatalog(run, state);
		const text = options.params === undefined ? mysqlSql : bindParams(mysqlSql, options.params);
		const { plan } = lookup(text, state);
		const reply = perform(plan, run, state, { ...options, owner, now });
		if (!reply.ok || reply.kind !== 'rows') return reply;
		return { ...reply, types: columnTypes(text, reply.columns, reply.rows, state) };
	} catch (e) {
		if (e instanceof BindRefusal) return refusal(e.refused, e.message);
		return mapSqliteError(String((e as Error)?.message ?? e), state, mysqlSql);
	}
}

/** the translation of a statement, for callers that want the class rows and not the result */
export function translationOf(mysqlSql: string, state: MysqlState): Translation {
	return lookup(mysqlSql, state);
}
