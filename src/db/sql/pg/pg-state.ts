import type { PgTableSchema } from './pg-ddl';
import type { VectorMetric } from './pg-vector';

/** one SQLite statement of a plan; `uses` is the highest `?n` it names, so the host binds that many */
export interface PgStep {
	sql: string;
	uses: number;
}

/** a SQLite statement with the values it binds */
export interface Bound {
	sql: string;
	params: unknown[];
}

/** a result column as the reply reports it; an undefined `oid` is read from the values */
export interface ReplyColumn {
	name: string;
	oid?: number;
	/** how the value is rendered: a packed vector as text, 0 and 1 as booleans, bytes as hex */
	kind?: 'vector' | 'bool' | 'bytea';
}

/** a bound text parameter that becomes a packed vector before the statement runs */
export interface ParamTransform {
	/** the one-based index of the `$n` */
	index: number;
	/** the dimensions the target column fixes, when the statement names it */
	dims?: number;
}

/** how a sequence function names its sequence: a string, a parameter, or a catalog lookup */
export type SeqArg =
	| { kind: 'literal'; value: string }
	| { kind: 'param'; index: number }
	| { kind: 'serial-of'; table: SeqArg; column: SeqArg };

/** a limit or offset, fixed in the text or read from a bound value */
export type CountArg = { kind: 'literal'; value: number } | { kind: 'param'; index: number };

/** the host steps of a distance query; see `runVector` in `pg-run.ts` */
export interface VectorPlan {
	metric: VectorMetric;
	table: string;
	column: string;
	dims?: number;
	/** the query vector: a bound text parameter or one fixed in the statement */
	query: { kind: 'param'; index: number } | { kind: 'value'; value: number[] };
	/** reads `rowid` and the vector of the rows the filter keeps; its last parameter is the row cursor */
	candidate: PgStep;
	/** the statement itself, with the distance read from `distIndex` and the rows held to `idsIndex` */
	final: PgStep;
	idsIndex: number;
	distIndex: number;
	limit?: CountArg;
	offset?: CountArg;
	/** farthest first, when the ORDER BY on the distance is DESC */
	descending?: boolean;
}

/** what a statement changes in the session or the catalog once it succeeded */
export interface PgEffect {
	catalogSet?: PgTableSchema;
	catalogDrop?: string[];
	settings?: [string, string][];
	resetSettings?: boolean;
	extensions?: string[];
}

/** the key a held lock is taken under; the owner model belongs to the LOCK TABLES lane */
export interface PgLockSeam {
	/** takes (`lock`) or releases (`unlock`) an advisory lock, or answers a refusal */
	advisory(
		op: 'lock' | 'unlock' | 'try-lock',
		key: string
	): { ok: true; held: boolean } | { ok: false; sqlstate: string; message: string };
}

/** what the host does with a translated statement */
export type PgPlan =
	| { kind: 'error'; sqlstate: string; message: string; refused?: string }
	| {
			kind: 'local';
			tag: string;
			result?: { columns: ReplyColumn[]; rows: unknown[][] };
			effect?: PgEffect;
	  }
	| {
			kind: 'read';
			step: PgStep;
			params: number;
			columns?: ReplyColumn[];
			/** catalog tables of the FROM list, which type the columns of a star */
			tables?: string[];
			transforms: ParamTransform[];
			vector?: VectorPlan;
	  }
	| {
			kind: 'write';
			steps: PgStep[];
			tag: 'INSERT' | 'UPDATE' | 'DELETE';
			params: number;
			/** the columns of a RETURNING clause; the last step returns its rows */
			returning?: ReplyColumn[];
			transforms: ParamTransform[];
			/** the sequence an insert that left its serial column out advances */
			serial?: { sequence: string };
	  }
	| { kind: 'ddl'; steps: PgStep[]; effect: PgEffect; tag: string }
	| {
			kind: 'transaction';
			op: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'release' | 'rollback-to';
			name?: string;
			readOnly?: boolean;
	  }
	| {
			kind: 'sequence';
			op: 'nextval' | 'currval' | 'lastval' | 'setval';
			args: SeqArg[];
			/** setval: reads the value to set, as the first cell of its first row */
			compute?: PgStep;
			params: number;
			isCalled?: boolean;
			name: string;
	  }
	| { kind: 'advisory'; op: 'lock' | 'unlock' | 'try-lock'; key: string; name: string };

/** the result of translating one PostgreSQL statement */
export interface PgTranslation {
	/** the class-table rows the statement touched, in the order they were met */
	classes: string[];
	plan: PgPlan;
}

/** what every connection to one database shares: the stored schema and the translation cache */
export interface PgDatabaseState {
	catalog: Map<string, PgTableSchema>;
	/** extensions CREATE EXTENSION recorded; held in memory, so a restart forgets them */
	extensions: Set<string>;
	loaded: boolean;
	/** bumps whenever the catalog changes, which retires every cached translation */
	epoch: number;
	cache: Map<string, { epoch: number; translation: PgTranslation }>;
	stats: { hits: number; misses: number };
}

/** the writes a session holds while a transaction is open */
export interface PgTransaction {
	writes: Bound[][];
	savepoints: { name: string; at: number }[];
	readOnly: boolean;
	/** an error inside the transaction: every statement answers 25P02 until ROLLBACK */
	failed: boolean;
}

/** the per-connection state a translation reads, plus the database state it shares */
export interface PgState {
	database: string;
	schema: string;
	user: string;
	serverVersion: string;
	/** session settings by lowercase name, as SET stores them */
	settings: Map<string, string>;
	db: PgDatabaseState;
	tx: PgTransaction | undefined;
	/** the last value each sequence handed this session, by sequence name */
	lastSerial: Map<string, number>;
	/** the last value any sequence handed this session */
	lastValue: number | undefined;
	maxStatementBytes: number;
	maxParams: number;
	maxLikeBytes: number;
	/** the advisory-lock owner model, absent until the LOCK TABLES lane lands */
	locks?: PgLockSeam;
}

/** the settings a session starts with, which SHOW answers */
export const DEFAULT_SETTINGS: ReadonlyArray<[string, string]> = [
	['server_encoding', 'UTF8'],
	['client_encoding', 'UTF8'],
	['standard_conforming_strings', 'on'],
	['max_identifier_length', '63'],
	['search_path', '"$user", public'],
	['timezone', 'UTC'],
	['datestyle', 'ISO, MDY'],
	['transaction_isolation', 'read committed'],
	['application_name', ''],
	['extra_float_digits', '1'],
	['bytea_output', 'hex'],
	['integer_datetimes', 'on'],
	['is_superuser', 'on'],
	['default_transaction_read_only', 'off'],
	['statement_timeout', '0'],
	['lock_timeout', '0']
];

/** a fresh database state with an empty catalog and an empty cache */
export function createPgDatabaseState(): PgDatabaseState {
	return {
		catalog: new Map(),
		extensions: new Set(),
		loaded: false,
		epoch: 0,
		cache: new Map(),
		stats: { hits: 0, misses: 0 }
	};
}

/** a fresh session over an empty catalog */
export function createPgState(options: Partial<PgState> = {}): PgState {
	return {
		database: 'drupflare',
		schema: 'public',
		user: 'drupflare',
		serverVersion: '17.0 (drupflare, SQLite)',
		settings: new Map(DEFAULT_SETTINGS),
		db: createPgDatabaseState(),
		tx: undefined,
		lastSerial: new Map(),
		lastValue: undefined,
		maxStatementBytes: 99_000,
		maxParams: 100,
		maxLikeBytes: 50,
		...options
	};
}
