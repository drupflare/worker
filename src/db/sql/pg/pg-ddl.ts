import { matchingParen, type Token } from '../lexer';
import { PgRefusal } from './pg-classes';

/** how a PostgreSQL type is stored and reported */
export interface PgTypeInfo {
	/** the canonical key, which is what the catalog records */
	key: string;
	/** the type OID the reply carries */
	oid: number;
	/** the SQLite column affinity the type is stored under */
	affinity: 'INTEGER' | 'TEXT' | 'REAL' | 'NUMERIC' | 'BLOB';
	/** what `format_type()` and `information_schema.columns.data_type` print */
	format: string;
	/** `information_schema.columns.udt_name` */
	udt: string;
	kind: 'int' | 'text' | 'bool' | 'float' | 'numeric' | 'bytea' | 'vector' | 'other';
}

const types = new Map<string, PgTypeInfo>();
const typeRow = (
	key: string,
	oid: number,
	affinity: PgTypeInfo['affinity'],
	format: string,
	udt: string,
	kind: PgTypeInfo['kind']
) => types.set(key, { key, oid, affinity, format, udt, kind });
typeRow('smallint', 21, 'INTEGER', 'smallint', 'int2', 'int');
typeRow('integer', 23, 'INTEGER', 'integer', 'int4', 'int');
typeRow('bigint', 20, 'INTEGER', 'bigint', 'int8', 'int');
typeRow('real', 700, 'REAL', 'real', 'float4', 'float');
typeRow('double precision', 701, 'REAL', 'double precision', 'float8', 'float');
typeRow('numeric', 1700, 'NUMERIC', 'numeric', 'numeric', 'numeric');
typeRow('text', 25, 'TEXT', 'text', 'text', 'text');
typeRow('varchar', 1043, 'TEXT', 'character varying', 'varchar', 'text');
typeRow('character', 1042, 'TEXT', 'character', 'bpchar', 'text');
typeRow('name', 19, 'TEXT', 'name', 'name', 'text');
typeRow('boolean', 16, 'INTEGER', 'boolean', 'bool', 'bool');
typeRow('bytea', 17, 'BLOB', 'bytea', 'bytea', 'bytea');
typeRow('uuid', 2950, 'TEXT', 'uuid', 'uuid', 'other');
typeRow('timestamp', 1114, 'TEXT', 'timestamp without time zone', 'timestamp', 'other');
typeRow('timestamptz', 1184, 'TEXT', 'timestamp with time zone', 'timestamptz', 'other');
typeRow('date', 1082, 'TEXT', 'date', 'date', 'other');
typeRow('time', 1083, 'TEXT', 'time without time zone', 'time', 'other');
typeRow('json', 114, 'TEXT', 'json', 'json', 'other');
typeRow('jsonb', 3802, 'TEXT', 'jsonb', 'jsonb', 'other');
// the type OID of vector is assigned by CREATE EXTENSION, so the reply carries text for it
typeRow('vector', 25, 'BLOB', 'vector', 'vector', 'vector');
typeRow('oid', 26, 'INTEGER', 'oid', 'oid', 'int');

const TYPE_NAMES: Record<string, string> = {
	smallint: 'smallint',
	int2: 'smallint',
	integer: 'integer',
	int: 'integer',
	int4: 'integer',
	bigint: 'bigint',
	int8: 'bigint',
	real: 'real',
	float4: 'real',
	'double precision': 'double precision',
	float8: 'double precision',
	float: 'double precision',
	numeric: 'numeric',
	decimal: 'numeric',
	text: 'text',
	varchar: 'varchar',
	'character varying': 'varchar',
	char: 'character',
	character: 'character',
	bpchar: 'character',
	name: 'name',
	boolean: 'boolean',
	bool: 'boolean',
	bytea: 'bytea',
	uuid: 'uuid',
	timestamp: 'timestamp',
	'timestamp without time zone': 'timestamp',
	timestamptz: 'timestamptz',
	'timestamp with time zone': 'timestamptz',
	date: 'date',
	time: 'time',
	'time without time zone': 'time',
	json: 'json',
	jsonb: 'jsonb',
	vector: 'vector',
	oid: 'oid'
};

const SERIAL_NAMES: Record<string, string> = {
	serial: 'integer',
	serial4: 'integer',
	smallserial: 'smallint',
	serial2: 'smallint',
	bigserial: 'bigint',
	serial8: 'bigint'
};

/** the type a key names */
export function typeInfo(key: string): PgTypeInfo {
	const info = types.get(key);
	if (info === undefined) throw new Error(`unknown type key ${key}`);
	return info;
}

/** a column as the catalog records it */
export interface PgColumn {
	name: string;
	/** a key of the type table */
	type: string;
	/** varchar and character length */
	length?: number;
	precision?: number;
	scale?: number;
	/** vector dimensions, when the column fixes them */
	dims?: number;
	notNull: boolean;
	/** the default as PostgreSQL prints it, such as `'x'::character varying` */
	default?: string;
	/** the default as SQLite text, when the column has one */
	defaultSql?: string;
	serial?: boolean;
	comment?: string;
}

/** an index or key as the catalog records it */
export interface PgIndex {
	name: string;
	unique: boolean;
	primary?: boolean;
	/** `btree`, or `hnsw` and `ivfflat`, which are kept in the catalog and not built */
	method: string;
	/** the key items as written, folded: column names or expressions */
	columns: string[];
	/** the partial-index predicate as written */
	where?: string;
}

/** a CHECK constraint */
export interface PgCheck {
	name: string;
	sql: string;
}

/** a table as the catalog records it, and as `cfw_pg_schema` stores it */
export interface PgTableSchema {
	name: string;
	columns: PgColumn[];
	primaryKey: string[];
	primaryKeyName?: string;
	uniques: { name: string; columns: string[] }[];
	checks: PgCheck[];
	indexes: PgIndex[];
	comment?: string;
}

/** a cursor over the significant tokens of a statement */
export class Cursor<T extends Token = Token> {
	i = 0;

	constructor(readonly t: readonly T[]) {}

	get done(): boolean {
		return this.i >= this.t.length;
	}

	peek(k = 0): T | undefined {
		return this.t[this.i + k];
	}

	/** the lowercase text of the next token when it is a bare word */
	word(k = 0): string | undefined {
		const tok = this.t[this.i + k];
		return tok?.type === 'identifier' ? tok.text.toLowerCase() : undefined;
	}

	/** takes the next token when it is one of the words */
	eat(...words: string[]): string | undefined {
		const w = this.word();
		if (w !== undefined && words.includes(w)) {
			this.i++;
			return w;
		}
		return undefined;
	}

	/** takes a run of words in order, or nothing */
	eatAll(...words: string[]): boolean {
		for (let k = 0; k < words.length; k++) if (this.word(k) !== words[k]) return false;
		this.i += words.length;
		return true;
	}

	/** takes the punctuation or operator token with this text */
	eatSym(text: string): boolean {
		const tok = this.t[this.i];
		if (
			tok !== undefined &&
			(tok.type === 'punct' || tok.type === 'operator') &&
			tok.text === text
		) {
			this.i++;
			return true;
		}
		return false;
	}

	expectSym(text: string): void {
		if (!this.eatSym(text)) {
			throw new PgRefusal('pg-unknown-statement', `expected ${text}`, '42601');
		}
	}

	/** the name a token carries: quoted names keep their case, bare names fold to lowercase */
	name(): string {
		const tok = this.t[this.i];
		if (tok === undefined || (tok.type !== 'identifier' && tok.type !== 'quoted_identifier')) {
			throw new PgRefusal('pg-unknown-statement', 'expected a name', '42601');
		}
		this.i++;
		return identText(tok);
	}

	/** a possibly schema-qualified name, answering the last part */
	qualifiedName(currentSchema = 'public'): string {
		let first = this.name();
		if (this.peek()?.text === '.' && this.peek()?.type === 'punct') {
			this.i++;
			const schema = first;
			first = this.name();
			if (schema !== currentSchema && schema !== 'public') {
				throw new PgRefusal(
					'pg-unknown-statement',
					`schema "${schema}" does not exist`,
					'3F000'
				);
			}
		}
		return first;
	}

	/** the tokens from here to the closing parenthesis of the group opened at the cursor */
	group(): T[] {
		const open = this.i;
		const close = matchingParen(this.t, open);
		if (close < 0)
			throw new PgRefusal('pg-unknown-statement', 'unbalanced parenthesis', '42601');
		this.i = close + 1;
		return this.t.slice(open + 1, close) as T[];
	}
}

/** the name an identifier token stands for */
export function identText(tok: Token): string {
	if (tok.type === 'quoted_identifier') return tok.text.slice(1, -1).replaceAll('""', '"');
	return tok.text.toLowerCase();
}

/** a SQLite name, quoted with backticks, which never falls back to a string the way "x" does */
export function quoteName(name: string): string {
	return `\`${name.replaceAll('`', '``')}\``;
}

/** what a column's type clause reads as */
export interface ParsedType {
	key: string;
	serial: boolean;
	length?: number;
	precision?: number;
	scale?: number;
	dims?: number;
}

/** reads a type name and its modifiers; arrays and unknown types are refused by name */
export function parseType(cur: Cursor): ParsedType {
	const first = cur.word();
	if (first === undefined) {
		throw new PgRefusal('pg-unknown-statement', 'expected a type name', '42601');
	}
	cur.i++;
	let words = first;
	let key: string | undefined = TYPE_NAMES[first];
	let serialKey: string | undefined = SERIAL_NAMES[first];
	if (first === 'double' && cur.eat('precision')) words = 'double precision';
	else if (first === 'character' && cur.eat('varying')) words = 'character varying';
	else if (first === 'timestamp' || first === 'time') {
		let mods = '';
		if (cur.peek()?.text === '(') cur.group();
		if (cur.eatAll('with', 'time', 'zone')) mods = ' with time zone';
		else if (cur.eatAll('without', 'time', 'zone')) mods = ' without time zone';
		words = first + mods;
	}
	key = TYPE_NAMES[words];
	serialKey = SERIAL_NAMES[words];
	const out: ParsedType = { key: key ?? '', serial: false };
	if (serialKey !== undefined) {
		out.key = serialKey;
		out.serial = true;
	} else if (key === undefined) {
		throw new PgRefusal('pg-cast-unknown-type', `type "${words}"`, '0A000');
	}
	if (cur.peek()?.text === '(' && cur.peek()?.type === 'punct') {
		const inner = cur.group().filter((t) => t.text !== ',');
		const nums = inner.map((t) => Number(t.text));
		if (inner.some((t) => t.type !== 'number')) {
			throw new PgRefusal(
				'pg-unknown-statement',
				'a type modifier must be a number',
				'42601'
			);
		}
		if (out.key === 'vector') {
			const dims = nums[0] as number;
			if (!Number.isInteger(dims) || dims < 1 || dims > 16_000) {
				throw new PgRefusal('pg-vector-type', `vector(${dims})`, '54000');
			}
			out.dims = dims;
		} else if (out.key === 'varchar' || out.key === 'character') {
			out.length = nums[0] as number;
		} else if (out.key === 'numeric') {
			if (nums[0] !== undefined) out.precision = nums[0];
			if (nums[1] !== undefined) out.scale = nums[1];
		}
	}
	const next = cur.peek();
	if (next !== undefined && (next.text === '[' || next.type === 'error')) {
		throw new PgRefusal('pg-array', 'an array type', '0A000');
	}
	return out;
}

/** the type OID of a column as `pg_attribute.atttypid` reports it */
export function columnOid(col: PgColumn): number {
	return typeInfo(col.type).oid;
}

/** `pg_attribute.atttypmod` for a column: length plus four, or -1 */
export function columnTypmod(col: PgColumn): number {
	if ((col.type === 'varchar' || col.type === 'character') && col.length !== undefined) {
		return col.length + 4;
	}
	if (col.type === 'numeric' && col.precision !== undefined) {
		return ((col.precision << 16) | (col.scale ?? 0)) + 4;
	}
	if (col.type === 'vector' && col.dims !== undefined) return col.dims;
	return -1;
}

/** `format_type()` for a column */
export function formatColumnType(col: PgColumn): string {
	const info = typeInfo(col.type);
	if ((col.type === 'varchar' || col.type === 'character') && col.length !== undefined) {
		return `${info.format}(${col.length})`;
	}
	if (col.type === 'numeric' && col.precision !== undefined) {
		return `numeric(${col.precision},${col.scale ?? 0})`;
	}
	if (col.type === 'vector' && col.dims !== undefined) return `vector(${col.dims})`;
	return info.format;
}

/** the sequence PostgreSQL names for a serial column */
export function sequenceName(table: string, column: string): string {
	return `${table}_${column}_seq`;
}

/** the constraint name PostgreSQL gives a unique key with no name */
export function uniqueName(table: string, columns: readonly string[]): string {
	return `${table}_${columns.join('_')}_key`;
}

/** what `information_schema.columns.column_default` and `pg_attrdef` print for a column */
export function defaultDisplay(table: string, col: PgColumn): string | undefined {
	if (col.serial === true) return `nextval('${sequenceName(table, col.name)}'::regclass)`;
	return col.default;
}

/** the SQLite column definition of one column, without its primary key */
export function columnSql(
	col: PgColumn,
	options: { primary?: 'autoincrement' | 'plain' } = {}
): string {
	const info = typeInfo(col.type);
	const q = quoteName(col.name);
	let sql = `${q} ${info.affinity}`;
	if (options.primary === 'autoincrement') sql += ' PRIMARY KEY AUTOINCREMENT';
	else if (options.primary === 'plain') sql += ' NOT NULL';
	else if (col.notNull) sql += ' NOT NULL';
	if (col.defaultSql !== undefined) sql += ` DEFAULT ${col.defaultSql}`;
	if (info.kind === 'vector') {
		const size = col.dims === undefined ? '' : ` AND length(${q}) = ${col.dims * 4}`;
		sql += ` CHECK (${q} IS NULL OR (typeof(${q}) = 'blob'${size}))`;
	} else if (info.kind === 'bool') {
		sql += ` CHECK (${q} IN (0, 1))`;
	}
	return sql;
}

/** the SQLite statements that create a table and the schema row that records it */
export function createTableSql(schema: PgTableSchema): string {
	const serial = schema.columns.find((c) => c.serial === true);
	const soleKey = schema.primaryKey.length === 1 ? schema.primaryKey[0] : undefined;
	if (serial !== undefined && serial.name !== soleKey) {
		throw new PgRefusal(
			'pg-serial-key',
			`serial column "${serial.name}" is not the whole primary key`,
			'0A000'
		);
	}
	const parts: string[] = [];
	for (const col of schema.columns) {
		let primary: 'autoincrement' | 'plain' | undefined;
		if (col.serial === true) primary = 'autoincrement';
		else if (schema.primaryKey.includes(col.name)) primary = undefined;
		parts.push(
			columnSql(
				{ ...col, notNull: col.notNull || schema.primaryKey.includes(col.name) },
				{ primary }
			)
		);
	}
	if (schema.primaryKey.length > 0 && serial === undefined) {
		parts.push(`PRIMARY KEY (${schema.primaryKey.map(quoteName).join(', ')})`);
	}
	for (const u of schema.uniques) parts.push(`UNIQUE (${u.columns.map(quoteName).join(', ')})`);
	for (const c of schema.checks) parts.push(`CHECK (${c.sql})`);
	return `CREATE TABLE ${quoteName(schema.name)} (${parts.join(', ')})`;
}

/** the table named in a stored definition row */
export function schemaToJson(schema: PgTableSchema): string {
	return JSON.stringify(schema);
}

/** reads a stored definition row back */
export function schemaFromJson(json: string): PgTableSchema {
	return JSON.parse(json) as PgTableSchema;
}

/** what the translator needs from the expression rewriter while it reads DDL */
export interface DdlHooks {
	/** a DEFAULT or CHECK expression as SQLite text */
	expr(tokens: Token[]): string;
	/** the text of tokens as the statement wrote them */
	source(tokens: Token[]): string;
}

const CONSTRAINT_WORDS = new Set([
	'not',
	'null',
	'default',
	'primary',
	'unique',
	'check',
	'references',
	'constraint',
	'collate',
	'generated'
]);

/** a default expression's tokens, up to the next constraint word at depth 0 */
function takeDefault(cur: Cursor): Token[] {
	const out: Token[] = [];
	let depth = 0;
	while (!cur.done) {
		const tok = cur.peek() as Token;
		if (tok.type === 'punct' && tok.text === '(') depth++;
		if (tok.type === 'punct' && tok.text === ')') depth--;
		if (
			depth === 0 &&
			tok.type === 'identifier' &&
			CONSTRAINT_WORDS.has(tok.text.toLowerCase())
		) {
			break;
		}
		out.push(tok);
		cur.i++;
	}
	return out;
}

const isSimpleLiteral = (t: Token[]): boolean =>
	(t.length === 1 && ['number', 'string'].includes((t[0] as Token).type)) ||
	(t.length === 1 && ['true', 'false', 'null'].includes((t[0] as Token).text.toLowerCase())) ||
	(t.length === 2 && (t[0] as Token).text === '-' && (t[1] as Token).type === 'number');

/** the PostgreSQL text `information_schema` prints for a default */
function displayDefault(col: PgColumn, tokens: Token[], hooks: DdlHooks): string {
	const text = hooks.source(tokens).trim();
	if (tokens.length === 1 && (tokens[0] as Token).type === 'string') {
		const info = typeInfo(col.type);
		if (info.kind === 'text' && col.type !== 'name') return `${text}::${formatColumnType(col)}`;
		return text;
	}
	return text;
}

/** one column definition: `name type constraints` */
function parseColumn(
	cur: Cursor,
	table: string,
	hooks: DdlHooks,
	keys: {
		primary: string[];
		primaryName?: string;
		uniques: { name: string; columns: string[] }[];
		checks: PgCheck[];
	}
): PgColumn {
	const name = cur.name();
	const type = parseType(cur);
	const col: PgColumn = { name, type: type.key, notNull: false };
	if (type.length !== undefined) col.length = type.length;
	if (type.precision !== undefined) col.precision = type.precision;
	if (type.scale !== undefined) col.scale = type.scale;
	if (type.dims !== undefined) col.dims = type.dims;
	if (type.serial) {
		col.serial = true;
		col.notNull = true;
	}
	let constraintName: string | undefined;
	while (!cur.done) {
		if (cur.eat('constraint')) {
			constraintName = cur.name();
			continue;
		}
		if (cur.eatAll('not', 'null')) col.notNull = true;
		else if (cur.eat('null')) col.notNull = type.serial;
		else if (cur.eat('default')) {
			const expr = takeDefault(cur);
			if (expr.length === 0)
				throw new PgRefusal('pg-unknown-statement', 'empty DEFAULT', '42601');
			if (expr.some((t) => t.text.toLowerCase() === 'nextval')) {
				throw new PgRefusal('pg-create-sequence', 'DEFAULT nextval()', '0A000');
			}
			const sql = hooks.expr(expr);
			col.defaultSql = isSimpleLiteral(expr) ? sql : `(${sql})`;
			col.default = displayDefault(col, expr, hooks);
		} else if (cur.eatAll('primary', 'key')) {
			if (keys.primary.length > 0) {
				throw new PgRefusal('pg-unknown-statement', 'multiple primary keys', '42P16');
			}
			keys.primary.push(name);
			if (constraintName !== undefined) keys.primaryName = constraintName;
			col.notNull = true;
		} else if (cur.eat('unique')) {
			keys.uniques.push({
				name: constraintName ?? uniqueName(table, [name]),
				columns: [name]
			});
		} else if (cur.eat('check')) {
			const inner = cur.group();
			keys.checks.push({
				name: constraintName ?? `${table}_${name}_check`,
				sql: hooks.expr(inner)
			});
		} else if (cur.eat('references')) {
			throw new PgRefusal('pg-foreign-key', 'REFERENCES', '0A000');
		} else if (cur.eat('generated')) {
			throw new PgRefusal('pg-generated-column', 'GENERATED', '0A000');
		} else if (cur.eat('collate')) {
			cur.name();
			throw new PgRefusal('pg-collate', 'a column collation', '0A000');
		} else {
			throw new PgRefusal(
				'pg-unknown-statement',
				`unexpected "${cur.peek()?.text}"`,
				'42601'
			);
		}
		constraintName = undefined;
	}
	return col;
}

/** a key column list `(a, b)` as names */
export function keyColumns(cur: Cursor): string[] {
	const inner = cur.group();
	const names: string[] = [];
	for (const tok of inner) {
		if (tok.text === ',') continue;
		if (tok.type === 'identifier' || tok.type === 'quoted_identifier')
			names.push(identText(tok));
		else
			throw new PgRefusal('pg-unknown-statement', 'a key item that is not a column', '42601');
	}
	return names;
}

/** splits the tokens of a parenthesised list at depth-0 commas */
export function splitItems<T extends Token>(tokens: readonly T[]): T[][] {
	const items: T[][] = [];
	let current: T[] = [];
	let depth = 0;
	for (const tok of tokens) {
		if (tok.type === 'punct' && tok.text === '(') depth++;
		if (tok.type === 'punct' && tok.text === ')') depth--;
		if (depth === 0 && tok.type === 'punct' && tok.text === ',') {
			items.push(current);
			current = [];
		} else current.push(tok);
	}
	if (current.length > 0) items.push(current);
	return items;
}

/**
 * Reads the body of CREATE TABLE (the tokens inside the parentheses) into a catalog entry.
 *
 * Foreign keys, generated columns, collations and the other table options PostgreSQL has are
 * refused by name; the translator turns the entry into SQLite DDL with `createTableSql`.
 */
export function parseTableBody(
	table: string,
	body: readonly Token[],
	hooks: DdlHooks
): PgTableSchema {
	const keys = {
		primary: [] as string[],
		primaryName: undefined as string | undefined,
		uniques: [] as { name: string; columns: string[] }[],
		checks: [] as PgCheck[]
	};
	const columns: PgColumn[] = [];
	for (const item of splitItems(body)) {
		const cur = new Cursor(item);
		const w = cur.word();
		let constraintName: string | undefined;
		if (w === 'constraint') {
			cur.i++;
			constraintName = cur.name();
		}
		const kind = cur.word();
		if (kind === 'primary') {
			cur.i++;
			cur.eat('key');
			if (keys.primary.length > 0) {
				throw new PgRefusal('pg-unknown-statement', 'multiple primary keys', '42P16');
			}
			keys.primary.push(...keyColumns(cur));
			keys.primaryName = constraintName;
		} else if (kind === 'unique') {
			cur.i++;
			const cols = keyColumns(cur);
			keys.uniques.push({ name: constraintName ?? uniqueName(table, cols), columns: cols });
		} else if (kind === 'check') {
			cur.i++;
			keys.checks.push({
				name: constraintName ?? `${table}_check`,
				sql: hooks.expr(cur.group())
			});
		} else if (kind === 'foreign' || kind === 'exclude') {
			throw new PgRefusal(
				kind === 'foreign' ? 'pg-foreign-key' : 'pg-create-table-option',
				kind,
				'0A000'
			);
		} else if (kind === 'like') {
			throw new PgRefusal('pg-create-table-option', 'LIKE', '0A000');
		} else {
			columns.push(parseColumn(cur, table, hooks, keys));
		}
	}
	if (columns.length === 0) {
		throw new PgRefusal('pg-unknown-statement', 'a table needs a column', '42601');
	}
	if (columns.length > 100) {
		throw new PgRefusal('pg-too-many-columns', `${columns.length} columns`, '54011');
	}
	const names = new Set<string>();
	for (const c of columns) {
		if (names.has(c.name)) {
			throw new PgRefusal(
				'pg-unknown-statement',
				`column "${c.name}" specified more than once`,
				'42701'
			);
		}
		names.add(c.name);
	}
	for (const k of keys.primary) {
		if (!names.has(k)) {
			throw new PgRefusal(
				'pg-unknown-statement',
				`column "${k}" named in key does not exist`,
				'42703'
			);
		}
	}
	for (const c of columns) if (keys.primary.includes(c.name)) c.notNull = true;
	const schema: PgTableSchema = {
		name: table,
		columns,
		primaryKey: keys.primary,
		uniques: keys.uniques,
		checks: keys.checks,
		indexes: []
	};
	if (keys.primaryName !== undefined) schema.primaryKeyName = keys.primaryName;
	return schema;
}

/** the name PostgreSQL gives the index behind a primary key */
export function primaryKeyName(schema: PgTableSchema): string {
	return schema.primaryKeyName ?? `${schema.name}_pkey`;
}

/** every index of a table as `pg_indexes` lists it, keys and explicit indexes together */
export function allIndexes(schema: PgTableSchema): PgIndex[] {
	const out: PgIndex[] = [];
	if (schema.primaryKey.length > 0) {
		out.push({
			name: primaryKeyName(schema),
			unique: true,
			primary: true,
			method: 'btree',
			columns: schema.primaryKey
		});
	}
	for (const u of schema.uniques) {
		out.push({ name: u.name, unique: true, method: 'btree', columns: u.columns });
	}
	out.push(...schema.indexes);
	return out;
}

/** the `indexdef` text `pg_indexes` prints */
export function indexDefinition(table: string, ix: PgIndex): string {
	const where = ix.where === undefined ? '' : ` WHERE ${ix.where}`;
	return `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${ix.name} ON public.${table} USING ${ix.method} (${ix.columns.join(', ')})${where}`;
}
