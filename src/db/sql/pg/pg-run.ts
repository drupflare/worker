import type { SqlRun } from '../exec';
import { PgRefusal } from './pg-classes';
import { schemaFromJson, sequenceName, typeInfo, type PgTableSchema } from './pg-ddl';
import {
	DEFAULT_SETTINGS,
	type Bound,
	type ParamTransform,
	type PgPlan,
	type PgState,
	type PgStep,
	type PgTransaction,
	type ReplyColumn,
	type SeqArg,
	type VectorPlan
} from './pg-state';
import { META_DDL, META_TABLE_NAME, translatePg } from './pg-translate';
import {
	distance,
	packVector,
	parseVector,
	TopK,
	unpackVector,
	VECTOR_CHUNK_ROWS,
	VECTOR_TOPK_MAX,
	VectorError,
	vectorText,
	type VectorMetric
} from './pg-vector';

/** the reply the bridge carries back to the client, in the PostgreSQL protocol's terms */
export type PgReply =
	| {
			ok: true;
			/** the command tag, such as `INSERT 0 1` or `SELECT 3` */
			tag: string;
			columns: { name: string; oid: number }[];
			/** every value in text form; null stays null */
			rows: (string | null)[][];
			classes: string[];
	  }
	| {
			ok: false;
			severity: 'ERROR';
			sqlstate: string;
			message: string;
			refused?: string;
			classes: string[];
	  };

/** how a host runs several statements as one unit; a Durable Object passes `transactionSync` */
export type PgAtomic = <T>(fn: () => T) => T;

export interface PgRunOptions {
	atomic: PgAtomic;
}

const CACHE_MAX = 256;

/** thrown to roll a speculative run back; carries what the run answered */
class Speculated {
	constructor(readonly reply: PgReply) {}
}

/** runs fn inside a host transaction and rolls it back, keeping only the reply */
function speculate(atomic: PgAtomic, fn: () => PgReply): PgReply {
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

/** loads the stored definitions once per database; the catalog is shared by its sessions */
export function ensureCatalog(run: SqlRun, state: PgState): void {
	if (state.db.loaded) return;
	run(META_DDL);
	for (const [def] of run(`SELECT def FROM ${META_TABLE_NAME}`).raw().toArray() as [string][]) {
		const schema = schemaFromJson(def);
		state.db.catalog.set(schema.name, schema);
	}
	state.db.loaded = true;
}

/** the SQLSTATE and message a SQLite error answers as */
export function mapSqliteError(message: string): { sqlstate: string; message: string } {
	const rules: [RegExp, string][] = [
		[/UNIQUE constraint failed|PRIMARY KEY must be unique/, '23505'],
		[/NOT NULL constraint failed/, '23502'],
		[/CHECK constraint failed/, '23514'],
		[/FOREIGN KEY constraint failed/, '23503'],
		[/no such table/, '42P01'],
		[/no such column/, '42703'],
		[/no such function/, '42883'],
		[/already exists/, '42P07'],
		[/syntax error|incomplete input/, '42601'],
		[/too many SQL variables/, '54000']
	];
	for (const [pattern, sqlstate] of rules)
		if (pattern.test(message)) return { sqlstate, message };
	return { sqlstate: 'XX000', message };
}

const errorReply = (
	classes: string[],
	sqlstate: string,
	message: string,
	refused?: string
): PgReply =>
	refused === undefined
		? { ok: false, severity: 'ERROR', sqlstate, message, classes }
		: { ok: false, severity: 'ERROR', sqlstate, message, refused, classes };

/** bytea in PostgreSQL's escape form: backslash doubled, bytes outside printable ASCII as octal */
function byteaEscape(bytes: Uint8Array): string {
	let out = '';
	for (const b of bytes) {
		if (b === 0x5c) out += '\\\\';
		else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
		else out += `\\${b.toString(8).padStart(3, '0')}`;
	}
	return out;
}

/** the text form of one value of a column of this kind */
function textOf(value: unknown, kind: ReplyColumn['kind'], state: PgState): string | null {
	if (value === null || value === undefined) return null;
	if (kind === 'vector' && (value instanceof ArrayBuffer || value instanceof Uint8Array)) {
		return vectorText(unpackVector(value));
	}
	if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
		const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
		if (state.settings.get('bytea_output') === 'escape') return byteaEscape(bytes);
		return `\\x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
	}
	if (kind === 'bool') return Number(value) !== 0 ? 't' : 'f';
	return String(value);
}

/** the values a statement binds, one per `?n` up to `uses`, with vector parameters packed */
function bindValues(
	params: readonly unknown[],
	uses: number,
	transforms: readonly ParamTransform[],
	dimsOf: (index: number) => number | undefined = () => undefined
): unknown[] {
	const out: unknown[] = [];
	for (let i = 1; i <= uses; i++) {
		let value: unknown = params[i - 1] ?? null;
		const transform = transforms.find((x) => x.index === i);
		if (transform !== undefined && value !== null) {
			const v = parseVector(String(value));
			const dims = transform.dims ?? dimsOf(i);
			if (dims !== undefined && v.length !== dims) {
				throw new VectorError(`expected ${dims} dimensions, not ${v.length}`, '22000');
			}
			value = packVector(v);
		}
		out.push(value);
	}
	return out;
}

function columnsOf(
	plan: { columns?: ReplyColumn[]; tables?: string[] },
	names: string[],
	state: PgState
): ReplyColumn[] {
	if (plan.columns !== undefined) return plan.columns;
	return names.map((name) => {
		for (const table of plan.tables ?? []) {
			const col = state.db.catalog.get(table)?.columns.find((c) => c.name === name);
			if (col !== undefined) {
				const info = typeInfo(col.type);
				return {
					name,
					oid: info.oid,
					...(info.kind === 'vector' ? { kind: 'vector' as const } : {})
				};
			}
		}
		return { name, oid: 25 };
	});
}

const toReplyColumns = (cols: ReplyColumn[]): { name: string; oid: number }[] =>
	cols.map((c) => ({ name: c.name, oid: c.oid ?? 25 }));

/** the rows the distance scan keeps, read in chunks of 256 by rowid, then the final statement over them */
function runVector(
	vp: VectorPlan,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState
): { columns: ReplyColumn[]; rows: unknown[][] } {
	const count = (arg: VectorPlan['limit']): number | undefined =>
		arg === undefined
			? undefined
			: arg.kind === 'literal'
				? arg.value
				: Number(params[arg.index - 1]);
	const limit = count(vp.limit);
	const offset = count(vp.offset) ?? 0;
	const k = limit === undefined ? VECTOR_TOPK_MAX : offset + limit;
	if (k > VECTOR_TOPK_MAX) {
		throw new VectorError(`a distance scan keeps at most ${VECTOR_TOPK_MAX} rows`, '54000');
	}
	const query =
		vp.query.kind === 'param'
			? parseVector(String(params[vp.query.index - 1]))
			: Float32Array.from(vp.query.value);
	const dims = vp.dims;
	if (dims !== undefined && query.length !== dims) {
		throw new VectorError(`expected ${dims} dimensions, not ${query.length}`, '22000');
	}
	const metric: VectorMetric = vp.metric;
	const top = new TopK(k, vp.descending === true);
	const candidateBase = bindValues(params, vp.candidate.uses - 1, []);
	let cursor = 0;
	let seen = 0;
	for (;;) {
		const chunk = run(vp.candidate.sql, ...candidateBase, cursor)
			.raw()
			.toArray() as [number, unknown][];
		for (const [rowid, blob] of chunk) {
			seen++;
			if (seen > VECTOR_TOPK_MAX && limit === undefined) {
				throw new VectorError(
					`a distance scan without LIMIT reads at most ${VECTOR_TOPK_MAX} rows`,
					'54000'
				);
			}
			const d =
				blob === null || blob === undefined
					? null
					: distance(metric, query, unpackVector(blob as ArrayBuffer | Uint8Array));
			top.push(Number(rowid), d);
		}
		if (chunk.length < VECTOR_CHUNK_ROWS) break;
		cursor = Number(chunk[chunk.length - 1]?.[0]);
	}
	const kept = top.result();
	const ids = JSON.stringify(kept.map((x) => x.id));
	const dist = JSON.stringify(
		Object.fromEntries(
			kept.map((x) => [String(x.id), x.d === null || Number.isNaN(x.d) ? null : x.d])
		)
	);
	const finalValues = bindValues(params, vp.final.uses, [], () => undefined);
	finalValues[vp.idsIndex - 1] = ids;
	finalValues[vp.distIndex - 1] = dist;
	const cursorResult = run(vp.final.sql, ...finalValues);
	return { columns: [], rows: cursorResult.raw().toArray() as unknown[][] };
}

/** the value of a sequence argument, resolved against the parameters */
function seqName(arg: SeqArg, params: readonly unknown[], state: PgState): string {
	if (arg.kind === 'literal') return arg.value;
	if (arg.kind === 'param') return String(params[arg.index - 1]);
	const table = seqName(arg.table, params, state);
	const column = seqName(arg.column, params, state);
	return sequenceName(table, column);
}

/** the table a serial sequence belongs to, found from the catalog */
function ownerOf(name: string, state: PgState): PgTableSchema | undefined {
	for (const schema of state.db.catalog.values()) {
		for (const col of schema.columns) {
			if (col.serial === true && sequenceName(schema.name, col.name) === name) return schema;
		}
	}
	return undefined;
}

function sequenceCall(
	plan: Extract<PgPlan, { kind: 'sequence' }>,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState
): PgReply {
	const classes: string[] = [];
	const name = seqName(plan.args[0] ?? { kind: 'literal', value: plan.name }, params, state);
	const owner = ownerOf(name, state);
	if (owner === undefined)
		return errorReply(classes, '42P01', `relation "${name}" does not exist`);
	const readSeq = (): number => {
		const row = run('SELECT seq FROM sqlite_sequence WHERE name = ?', owner.name)
			.raw()
			.toArray()[0];
		return row === undefined ? 0 : Number((row as unknown[])[0]);
	};
	const writeSeq = (value: number): void => {
		const cursor = run('UPDATE sqlite_sequence SET seq = ? WHERE name = ?', value, owner.name);
		if (cursor.rowsWritten === 0)
			run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', owner.name, value);
	};
	let value: number;
	if (plan.op === 'nextval') {
		value = readSeq() + 1;
		writeSeq(value);
		state.lastSerial.set(name, value);
		state.lastValue = value;
	} else if (plan.op === 'currval') {
		const last = state.lastSerial.get(name);
		if (last === undefined) {
			return errorReply(
				classes,
				'55000',
				`currval of sequence "${name}" is not yet defined in this session`
			);
		}
		value = last;
	} else if (plan.op === 'lastval') {
		if (state.lastValue === undefined) {
			return errorReply(classes, '55000', 'lastval is not yet defined in this session');
		}
		value = state.lastValue;
	} else {
		if (plan.compute === undefined) {
			return errorReply(classes, '0A000', 'setval needs a value');
		}
		const first = run(plan.compute.sql, ...bindValues(params, plan.compute.uses, []))
			.raw()
			.toArray()[0] as unknown[] | undefined;
		value = Number(first?.[0]);
		writeSeq(plan.isCalled === false ? value - 1 : value);
		state.lastSerial.set(name, value);
		state.lastValue = value;
	}
	return {
		ok: true,
		tag: 'SELECT 1',
		columns: [{ name: plan.name, oid: 20 }],
		rows: [[String(value)]],
		classes
	};
}

/** a statement's effect on the session settings, the catalog and the translation cache */
function applySettings(state: PgState, settings: [string, string][] | undefined): void {
	for (const [name, value] of settings ?? []) {
		if (value === '__default__') {
			const dflt = DEFAULT_SETTINGS.find(([n]) => n === name);
			if (dflt !== undefined) state.settings.set(name, dflt[1]);
			else state.settings.delete(name);
		} else state.settings.set(name, value);
	}
}

/**
 * Runs one PostgreSQL statement over SQLite: translates it, runs every SQLite statement it becomes,
 * and answers in the PostgreSQL reply shape. A refusal comes back as an error reply that names the
 * class row, never as an empty success.
 *
 * Writes inside an open transaction are held and replayed at COMMIT, as the MySQL lane does, so the
 * only SQLite transaction is the one `options.atomic` opens for each statement or commit.
 */
export function executePg(
	sql: string,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState,
	options: PgRunOptions
): PgReply {
	ensureCatalog(run, state);
	const translated = translateCached(sql, state);
	const classes = translated.classes.slice();
	const plan = translated.plan;
	const tx = state.tx;
	if (
		tx?.failed === true &&
		!(plan.kind === 'transaction' && (plan.op === 'rollback' || plan.op === 'rollback-to'))
	) {
		classes.push('pg-aborted-transaction');
		return errorReply(
			classes,
			'25P02',
			'current transaction is aborted, commands ignored until end of transaction block'
		);
	}
	try {
		return perform(plan, params, run, state, options, classes);
	} catch (e) {
		if (tx !== undefined) tx.failed = true;
		if (e instanceof PgRefusal) return errorReply(classes, e.sqlstate, e.message, e.id);
		if (e instanceof VectorError) return errorReply(classes, e.sqlstate, e.message);
		const mapped = mapSqliteError(String((e as Error)?.message ?? e));
		return errorReply(classes, mapped.sqlstate, mapped.message);
	}
}

function translateCached(sql: string, state: PgState): ReturnType<typeof translatePg> {
	const key = `${state.schema}\u0000${sql}`;
	const hit = state.db.cache.get(key);
	if (hit !== undefined && hit.epoch === state.db.epoch) {
		state.db.stats.hits++;
		return hit.translation;
	}
	state.db.stats.misses++;
	const translation = translatePg(sql, state);
	if (state.db.cache.size >= CACHE_MAX)
		state.db.cache.delete(state.db.cache.keys().next().value as string);
	state.db.cache.set(key, { epoch: state.db.epoch, translation });
	return translation;
}

function perform(
	plan: PgPlan,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState,
	options: PgRunOptions,
	classes: string[]
): PgReply {
	if (plan.kind === 'error')
		return errorReply(classes, plan.sqlstate, plan.message, plan.refused);
	if (plan.kind === 'transaction') return transaction(plan, run, state, options, classes);
	if (plan.kind === 'advisory') {
		if (state.locks === undefined)
			return errorReply(
				classes,
				'0A000',
				'advisory locks are not available',
				'pg-advisory-lock'
			);
		const answer = state.locks.advisory(plan.op, plan.key);
		if (!answer.ok) return errorReply(classes, answer.sqlstate, answer.message);
		const boolean = plan.op !== 'lock';
		return {
			ok: true,
			tag: 'SELECT 1',
			columns: [{ name: plan.name, oid: boolean ? 16 : 2278 }],
			rows: [[boolean ? (answer.held ? 't' : 'f') : '']],
			classes
		};
	}
	if (plan.kind === 'sequence') return { ...sequenceCall(plan, params, run, state), classes };
	if (plan.kind === 'local') {
		applySettings(state, plan.effect?.settings);
		for (const name of plan.effect?.extensions ?? []) state.db.extensions.add(name);
		if (plan.effect?.resetSettings === true) {
			state.settings.clear();
			for (const [k, v] of DEFAULT_SETTINGS) state.settings.set(k, v);
		}
		// SHOW and the catalog answers are baked into a cached translation, so a change retires them
		if (plan.effect !== undefined) state.db.epoch++;
		const result = plan.result;
		return {
			ok: true,
			tag: plan.tag,
			columns: toReplyColumns(result?.columns ?? []),
			rows: (result?.rows ?? []).map((r) =>
				r.map((v) => (v === null || v === undefined ? null : String(v)))
			),
			classes
		};
	}
	if (plan.kind === 'ddl') {
		commitHeld(run, state, options);
		options.atomic(() => {
			for (const step of plan.steps) run(step.sql, ...bindValues([], step.uses, []));
		});
		applyCatalog(plan.effect, state);
		return { ok: true, tag: plan.tag, columns: [], rows: [], classes };
	}
	if (plan.kind === 'read') return read(plan, params, run, state, options, classes);
	return write(plan, params, run, state, options, classes);
}

/** a catalog change retires every cached translation, since each one read the old catalog */
function applyCatalog(
	effect: { catalogSet?: PgTableSchema; catalogDrop?: string[] },
	state: PgState
): void {
	for (const name of effect.catalogDrop ?? []) state.db.catalog.delete(name);
	if (effect.catalogSet !== undefined)
		state.db.catalog.set(effect.catalogSet.name, effect.catalogSet);
	if (effect.catalogSet !== undefined || (effect.catalogDrop ?? []).length > 0) state.db.epoch++;
}

/** runs the writes a transaction holds, in one host transaction, and ends the held state */
function commitHeld(run: SqlRun, state: PgState, options: PgRunOptions): void {
	const tx = state.tx;
	if (tx === undefined || tx.writes.length === 0) return;
	state.tx = undefined;
	options.atomic(() => {
		for (const bound of tx.writes.flat()) run(bound.sql, ...bound.params);
	});
}

function replayHeld(run: SqlRun, tx: PgTransaction): void {
	for (const bound of tx.writes.flat()) run(bound.sql, ...bound.params);
}

function transaction(
	plan: Extract<PgPlan, { kind: 'transaction' }>,
	run: SqlRun,
	state: PgState,
	options: PgRunOptions,
	classes: string[]
): PgReply {
	const done = (tag: string): PgReply => ({ ok: true, tag, columns: [], rows: [], classes });
	if (plan.op === 'begin') {
		if (state.tx === undefined) {
			state.tx = {
				writes: [],
				savepoints: [],
				readOnly: plan.readOnly === true,
				failed: false
			};
		}
		return done('BEGIN');
	}
	if (plan.op === 'commit') {
		const tx = state.tx;
		if (tx?.failed === true) {
			state.tx = undefined;
			return done('ROLLBACK');
		}
		commitHeld(run, state, options);
		return done('COMMIT');
	}
	if (plan.op === 'rollback') {
		state.tx = undefined;
		return done('ROLLBACK');
	}
	const tx = state.tx;
	if (tx === undefined) {
		return errorReply(
			classes,
			'25P01',
			`${plan.op === 'savepoint' ? 'SAVEPOINT' : 'RELEASE SAVEPOINT'} can only be used in transaction blocks`
		);
	}
	if (plan.op === 'savepoint') {
		tx.savepoints = tx.savepoints.filter((s) => s.name !== plan.name);
		tx.savepoints.push({ name: plan.name as string, at: tx.writes.length });
		return done('SAVEPOINT');
	}
	const at = tx.savepoints.findIndex((s) => s.name === plan.name);
	if (at < 0) return errorReply(classes, '3B001', `savepoint "${plan.name}" does not exist`);
	if (plan.op === 'release') {
		tx.savepoints.length = at;
		return done('RELEASE');
	}
	tx.writes.length = (tx.savepoints[at] as { at: number }).at;
	tx.savepoints.length = at + 1;
	tx.failed = false;
	return done('ROLLBACK');
}

function read(
	plan: Extract<PgPlan, { kind: 'read' }>,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState,
	options: PgRunOptions,
	classes: string[]
): PgReply {
	const tx = state.tx;
	const held = tx !== undefined && tx.writes.length > 0;
	const body = (): PgReply => {
		if (held) replayHeld(run, tx as PgTransaction);
		if (plan.vector !== undefined) {
			const out = runVector(plan.vector, params, run, state);
			return {
				ok: true,
				tag: `SELECT ${out.rows.length}`,
				columns: toReplyColumns(columnsOf(plan, [], state)),
				rows: out.rows.map((r) => r.map((v) => textOf(v, undefined, state))),
				classes
			};
		}
		const values = bindValues(params, plan.step.uses, plan.transforms);
		const cursor = run(plan.step.sql, ...values);
		const raw = cursor.raw().toArray() as unknown[][];
		const cols = columnsOf(plan, cursor.columnNames, state);
		return {
			ok: true,
			tag: `SELECT ${raw.length}`,
			columns: toReplyColumns(cols),
			rows: raw.map((r) => r.map((v, i) => textOf(v, cols[i]?.kind, state))),
			classes
		};
	};
	return held ? speculate(options.atomic, body) : body();
}

function write(
	plan: Extract<PgPlan, { kind: 'write' }>,
	params: readonly unknown[],
	run: SqlRun,
	state: PgState,
	options: PgRunOptions,
	classes: string[]
): PgReply {
	const tx = state.tx;
	if (tx?.readOnly === true) {
		return errorReply(classes, '25006', 'cannot execute a write in a read-only transaction');
	}
	const bound: Bound[] = plan.steps.map((step: PgStep) => ({
		sql: step.sql,
		params: bindValues(params, step.uses, plan.transforms)
	}));
	const held = tx !== undefined && tx.writes.length > 0;
	const body = (): PgReply => {
		if (held) replayHeld(run, tx as PgTransaction);
		let rows: unknown[][] = [];
		let cols: ReplyColumn[] = plan.returning ?? [];
		const steps = (): void => {
			bound.forEach((b, i) => {
				const cursor = run(b.sql, ...b.params);
				if (i === bound.length - 1 && plan.returning !== undefined)
					rows = cursor.raw().toArray() as unknown[][];
			});
		};
		// a speculated statement already runs inside a host transaction, and a nested one is refused
		if (tx === undefined) options.atomic(steps);
		else steps();
		const changes = Number((run('SELECT changes()').raw().toArray()[0] as unknown[])[0]);
		const affected = plan.returning !== undefined ? rows.length : changes;
		if (plan.serial !== undefined) {
			const id = Number(
				(run('SELECT last_insert_rowid()').raw().toArray()[0] as unknown[])[0]
			);
			state.lastSerial.set(plan.serial.sequence, id);
			state.lastValue = id;
		}
		const tag = plan.tag === 'INSERT' ? `INSERT 0 ${affected}` : `${plan.tag} ${affected}`;
		return {
			ok: true,
			tag,
			columns: toReplyColumns(cols),
			rows: rows.map((r) => r.map((v, i) => textOf(v, cols[i]?.kind, state))),
			classes
		};
	};
	if (tx !== undefined) {
		if (tx.writes.length >= 100) {
			return errorReply(
				classes,
				'54000',
				'a transaction holds at most 100 writes',
				'transaction-too-large'
			);
		}
		const reply = speculate(options.atomic, body);
		if (reply.ok) tx.writes.push(bound);
		return reply;
	}
	return body();
}
