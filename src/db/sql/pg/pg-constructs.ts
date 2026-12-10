import { matchingParen, type Token, type TokenType } from '../lexer';
import { encodeSqliteString } from '../literal';
import {
	CATALOG_RELATIONS,
	catalogRelation,
	formatTypeExpr,
	HOST_FUNCTIONS,
	REFUSED_CATALOG_RELATIONS,
	regclassLookup
} from './pg-catalog';
import { PgRefusal } from './pg-classes';
import { Cursor, identText, parseType, quoteName, sequenceName, typeInfo } from './pg-ddl';
import type { ParamTransform, PgPlan, PgState, SeqArg } from './pg-state';
import { packVector, parseVector, VectorError } from './pg-vector';

/** a token of a statement being rewritten: the lexer's token, plus the blank before it */
export interface Tk extends Token {
	/** whether the statement had white space before this token */
	ws: boolean;
	/** SQLite text that later passes leave alone */
	done?: boolean;
}

/** a synthetic token holding SQLite text */
export function mk(text: string, type: TokenType = 'identifier', ws = true, done = true): Tk {
	return { type, text, offset: -1, length: text.length, ws, done };
}

/** what a rewrite needs from the translation it runs in */
export interface PgContext {
	state: PgState;
	/** records a class-table row the statement touched */
	note(id: string): void;
	/** the highest `$n` met and the parameters that become vectors */
	params: { max: number; transforms: ParamTransform[] };
	/** the expression passes over a token list */
	rewrite(tokens: Tk[]): Tk[];
	/** SQLite text for rewritten tokens */
	text(tokens: Tk[]): string;
}

/** one case of a construct: a statement and what its main step becomes, or the error it answers */
export interface PgCase {
	sql: string;
	becomes: string | { sqlstate: string };
}

/**
 * A rule the translator applies to a statement or to a piece of one.
 *
 * `id` is a row of the class table. An `expression` construct matches at a token and answers
 * the end of what it replaces; its rewrite answers the replacement tokens. A `statement`
 * construct matches the whole statement and answers a plan. Adding a construct means a row, an
 * entry here and its cases.
 */
export interface PgConstruct {
	id: string;
	scope: 'expression' | 'statement';
	match(t: readonly Tk[], at: number, ctx: PgContext): number | undefined;
	rewrite(t: readonly Tk[], at: number, end: number, ctx: PgContext): Tk[] | PgPlan;
	cases: PgCase[];
}

export const word = (t: Tk | undefined): string | undefined =>
	t?.type === 'identifier' ? t.text.toLowerCase() : undefined;

export const isSym = (t: Tk | undefined, text: string): boolean =>
	t !== undefined && (t.type === 'punct' || t.type === 'operator') && t.text === text;

const isOpen = (t: Tk | undefined): boolean => isSym(t, '(');

/** the value of a PostgreSQL string token: standard, E'' with escapes, or dollar-quoted */
export function pgStringValue(text: string): string {
	if (text.startsWith('$')) {
		const tag = text.slice(0, text.indexOf('$', 1) + 1);
		return text.slice(tag.length, text.length - tag.length);
	}
	const escape = text[0] === 'E' || text[0] === 'e';
	const body = text.slice(escape ? 2 : text[0] === 'N' || text[0] === 'n' ? 2 : 1, -1);
	if (!escape) return body.replaceAll("''", "'");
	let out = '';
	for (let i = 0; i < body.length; i++) {
		const c = body[i] as string;
		if (c === "'" && body[i + 1] === "'") {
			out += "'";
			i++;
		} else if (c !== '\\') out += c;
		else {
			const n = body[++i] as string;
			if (n === 'n') out += '\n';
			else if (n === 't') out += '\t';
			else if (n === 'r') out += '\r';
			else if (n === 'b') out += '\b';
			else if (n === 'f') out += '\f';
			else if (n === 'x' && /^[0-9a-fA-F]{1,2}/.test(body.slice(i + 1))) {
				const h = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1)) as RegExpExecArray;
				out += String.fromCharCode(parseInt(h[0], 16));
				i += h[0].length;
			} else if ((n === 'u' || n === 'U') && /^[0-9a-fA-F]{4}/.test(body.slice(i + 1))) {
				const len = n === 'u' ? 4 : 8;
				out += String.fromCodePoint(parseInt(body.slice(i + 1, i + 1 + len), 16));
				i += len;
			} else if (/[0-7]/.test(n)) {
				const o = /^[0-7]{1,3}/.exec(body.slice(i)) as RegExpExecArray;
				out += String.fromCharCode(parseInt(o[0], 8));
				i += o[0].length - 1;
			} else out += n;
		}
	}
	return out;
}

/** SQLite text for tokens: leaf tokens converted, blanks as the statement had them */
export function emitText(tokens: readonly Tk[], ctx: Pick<PgContext, 'params'>): string {
	let out = '';
	tokens.forEach((tok, i) => {
		let text = tok.text;
		if (tok.done !== true) {
			if (tok.type === 'string') text = encodeSqliteString(pgStringValue(tok.text));
			else if (tok.type === 'quoted_identifier') text = quoteName(identText(tok));
			else if (tok.type === 'parameter') {
				const n = Number(tok.text.slice(1));
				if (n > ctx.params.max) ctx.params.max = n;
				text = `?${n}`;
			} else if (tok.type === 'national_string')
				text = encodeSqliteString(pgStringValue(tok.text));
		}
		out += (i > 0 && tok.ws ? ' ' : '') + text;
	});
	return out;
}

/** the tokens of a statement as Tk, dropping blanks and comments and noting where they were */
export function toTk(tokens: readonly Token[]): Tk[] {
	const out: Tk[] = [];
	let ws = false;
	for (const tok of tokens) {
		if (
			tok.type === 'whitespace' ||
			tok.type === 'comment' ||
			tok.type === 'executable_comment'
		) {
			ws = true;
			continue;
		}
		out.push({ ...tok, ws });
		ws = false;
	}
	return out;
}

/** the closing parenthesis of the group opened at `open` */
function close(t: readonly Tk[], open: number): number {
	const c = matchingParen(t, open);
	if (c < 0) throw new PgRefusal('pg-unknown-statement', 'unbalanced parenthesis', '42601');
	return c;
}

/** the arguments of the call whose `(` is at `open`, split at depth-0 commas */
export function callArgs(t: readonly Tk[], open: number): { args: Tk[][]; end: number } {
	const end = close(t, open);
	const args: Tk[][] = [];
	let cur: Tk[] = [];
	let depth = 0;
	for (let i = open + 1; i < end; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		if (isSym(tok, ')')) depth--;
		if (depth === 0 && isSym(tok, ',')) {
			args.push(cur);
			cur = [];
		} else cur.push(tok);
	}
	if (cur.length > 0 || args.length > 0) args.push(cur);
	return { args, end: end + 1 };
}

/** parentheses around some tokens */
export const paren = (inner: Tk[]): Tk[] => [mk('(', 'punct'), ...inner, mk(')', 'punct', false)];

const str = (value: string): Tk => mk(encodeSqliteString(value), 'string', true, true);

// #region casts

/** the index where the operand of the `::` at `s` begins */
function operandStart(t: readonly Tk[], s: number): number {
	const j = s - 1;
	const tok = t[j];
	if (tok === undefined)
		throw new PgRefusal('pg-unknown-statement', 'a cast with no operand', '42601');
	let start = j;
	if (isSym(tok, ')')) {
		let depth = 0;
		let k = j;
		for (; k >= 0; k--) {
			const x = t[k] as Tk;
			if (isSym(x, ')')) depth++;
			if (isSym(x, '(') && --depth === 0) break;
		}
		start = k;
		const before = t[k - 1];
		if (
			before !== undefined &&
			(before.type === 'identifier' || before.type === 'quoted_identifier') &&
			![
				'in',
				'and',
				'or',
				'not',
				'on',
				'when',
				'then',
				'else',
				'where',
				'select',
				'by',
				'from'
			].includes(before.text.toLowerCase())
		) {
			start = k - 1;
		}
	} else if (
		['string', 'number', 'parameter', 'identifier', 'quoted_identifier'].includes(tok.type)
	) {
		start = j;
	} else {
		throw new PgRefusal('pg-unknown-statement', `a cast after "${tok.text}"`, '42601');
	}
	while (
		start >= 2 &&
		isSym(t[start - 1], '.') &&
		['identifier', 'quoted_identifier'].includes((t[start - 2] as Tk).type)
	) {
		start -= 2;
	}
	return start;
}

/** the SQLite CAST target for a type key */
const CAST_TARGET: Record<string, string> = {
	smallint: 'INTEGER',
	integer: 'INTEGER',
	bigint: 'INTEGER',
	oid: 'INTEGER',
	real: 'REAL',
	float4: 'REAL',
	float8: 'REAL',
	'double precision': 'REAL',
	numeric: 'NUMERIC',
	text: 'TEXT',
	varchar: 'TEXT',
	character: 'TEXT',
	name: 'TEXT'
};

const TRUE_WORDS = "('t', 'true', 'y', 'yes', 'on', '1')";
const FALSE_WORDS = "('f', 'false', 'n', 'no', 'off', '0')";

/**
 * Rewrites every `expr::type` into SQLite, left to right.
 *
 * Integer, real, numeric and text types become `CAST`. A text or parameter cast to `vector`
 * becomes a packed blob (a literal) or a vector parameter. `::regclass` becomes a lookup in
 * the catalog. Types that are text in SQLite (json, uuid, the date and time types) pass the
 * operand through. An unknown type is refused by name.
 */
export function rewriteCasts(t: Tk[], ctx: PgContext): Tk[] {
	let tokens = t;
	for (let guard = 0; guard < 500; guard++) {
		const s = tokens.findIndex((x) => x.type === 'operator' && x.text === '::');
		if (s < 0) return tokens;
		const start = operandStart(tokens, s);
		const operand = tokens.slice(start, s);
		const typeStart = s + 1;
		const rest = tokens.slice(typeStart);
		if (rest.length === 0)
			throw new PgRefusal('pg-unknown-statement', 'a cast with no type', '42601');
		let parsed;
		let used: number;
		if (word(rest[0]) === 'regclass') {
			parsed = undefined;
			used = 1;
		} else {
			const cur = new Cursor(rest);
			parsed = parseType(cur);
			used = cur.i;
		}
		const end = typeStart + used;
		ctx.note('pg-cast');
		let replacement: Tk[];
		if (parsed === undefined) {
			ctx.note('pg-regclass');
			replacement = [
				mk(
					regclassLookup(ctx.text(ctx.rewrite(operand)), ctx.state),
					'identifier',
					operand[0]?.ws ?? true
				)
			];
		} else if (parsed.key === 'vector') {
			ctx.note('pg-vector-literal');
			replacement = castVector(operand, parsed.dims, ctx);
		} else if (parsed.key === 'boolean') {
			const x = ctx.text(ctx.rewrite(operand));
			replacement = [
				mk(
					`(CASE WHEN ${x} IS NULL THEN NULL WHEN lower(CAST(${x} AS TEXT)) IN ${TRUE_WORDS} THEN 1 WHEN lower(CAST(${x} AS TEXT)) IN ${FALSE_WORDS} THEN 0 ELSE abs(-9223372036854775808) END)`,
					'identifier',
					operand[0]?.ws ?? true
				)
			];
		} else if (CAST_TARGET[parsed.key] !== undefined) {
			replacement = [
				mk('CAST', 'identifier', operand[0]?.ws ?? true),
				mk('(', 'punct', false),
				...operand.map((x, i) => (i === 0 ? { ...x, ws: false } : x)),
				mk('AS'),
				mk(CAST_TARGET[parsed.key] as string),
				mk(')', 'punct', false)
			];
		} else if (parsed.key === 'bytea') {
			const lit =
				operand.length === 1 && operand[0]?.type === 'string'
					? pgStringValue((operand[0] as Tk).text)
					: undefined;
			if (lit === undefined || !/^\\x([0-9a-fA-F]{2})*$/.test(lit)) {
				throw new PgRefusal(
					'pg-cast-unknown-type',
					'bytea from anything but a \\x literal',
					'0A000'
				);
			}
			replacement = [mk(`x'${lit.slice(2)}'`, 'hex', operand[0]?.ws ?? true)];
		} else {
			// json, jsonb, uuid, timestamp, date and time are text here, so the operand is the value
			replacement = operand;
		}
		tokens = [...tokens.slice(0, start), ...replacement, ...tokens.slice(end)];
	}
	throw new PgRefusal('pg-unknown-statement', 'too many casts in one statement', '54001');
}

function castVector(operand: Tk[], dims: number | undefined, ctx: PgContext): Tk[] {
	const only = operand.length === 1 ? (operand[0] as Tk) : undefined;
	if (only?.type === 'string') {
		let v: Float32Array;
		try {
			v = parseVector(pgStringValue(only.text));
		} catch (e) {
			if (e instanceof VectorError)
				throw new PgRefusal('pg-vector-literal', e.message, e.sqlstate);
			throw e;
		}
		if (dims !== undefined && v.length !== dims) {
			throw new PgRefusal(
				'pg-vector-dims',
				`expected ${dims} dimensions, not ${v.length}`,
				'22000'
			);
		}
		const bytes = new Uint8Array(packVector(v));
		let hex = '';
		for (const b of bytes) hex += b.toString(16).padStart(2, '0');
		return [mk(`x'${hex}'`, 'hex', only.ws)];
	}
	if (only?.type === 'parameter') {
		const index = Number(only.text.slice(1));
		const existing = ctx.params.transforms.find((x) => x.index === index);
		if (existing === undefined)
			ctx.params.transforms.push(dims === undefined ? { index } : { index, dims });
		return [only];
	}
	return operand;
}

// #endregion

// #region helpers for expression constructs

const KEYWORDS_ENDING_OPERAND = new Set([
	'and',
	'or',
	'escape',
	'then',
	'else',
	'end',
	'when',
	'order',
	'group',
	'limit',
	'offset',
	'having',
	'union',
	'intersect',
	'except',
	'returning',
	'where',
	'on',
	'is',
	'not',
	'in',
	'like',
	'ilike',
	'between',
	'for',
	'window',
	'fetch',
	'join',
	'left',
	'right',
	'inner',
	'full',
	'cross'
]);

/** the end of the operand that starts at `from`: stops at a keyword or comparison at depth 0 */
function operandEnd(t: readonly Tk[], from: number): number {
	let depth = 0;
	for (let i = from; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) {
			if (depth === 0) return i;
			depth--;
		} else if (depth === 0) {
			if (isSym(tok, ',') || isSym(tok, ';')) return i;
			const w = word(tok);
			if (w !== undefined && KEYWORDS_ENDING_OPERAND.has(w)) return i;
			if (
				tok.type === 'operator' &&
				['=', '<>', '!=', '<', '>', '<=', '>='].includes(tok.text)
			)
				return i;
		}
	}
	return t.length;
}

const FUNCTION_REFUSALS: Record<string, string> = {
	// arrays
	unnest: 'pg-array',
	array_agg: 'pg-array',
	array_length: 'pg-array',
	array_position: 'pg-array',
	array_to_string: 'pg-array',
	string_to_array: 'pg-array',
	array_append: 'pg-array',
	array_cat: 'pg-array',
	cardinality: 'pg-array',
	// full text
	to_tsvector: 'pg-fulltext',
	to_tsquery: 'pg-fulltext',
	plainto_tsquery: 'pg-fulltext',
	phraseto_tsquery: 'pg-fulltext',
	websearch_to_tsquery: 'pg-fulltext',
	ts_rank: 'pg-fulltext',
	ts_headline: 'pg-fulltext',
	tsvector: 'pg-fulltext',
	tsquery: 'pg-fulltext',
	// time, which SQLite stores as text without a zone
	clock_timestamp: 'pg-datetime',
	statement_timestamp: 'pg-datetime',
	transaction_timestamp: 'pg-datetime',
	timeofday: 'pg-datetime',
	date_trunc: 'pg-datetime',
	date_part: 'pg-datetime',
	extract: 'pg-datetime',
	age: 'pg-datetime',
	to_char: 'pg-datetime',
	to_date: 'pg-datetime',
	to_timestamp: 'pg-datetime',
	make_date: 'pg-datetime',
	// descriptions the catalog does not hold
	col_description: 'pg-catalog-unsupported',
	obj_description: 'pg-catalog-unsupported',
	pg_get_indexdef: 'pg-catalog-unsupported',
	pg_get_constraintdef: 'pg-catalog-unsupported'
};

const BARE_DATETIME = new Set([
	'current_timestamp',
	'current_date',
	'current_time',
	'localtimestamp',
	'localtime'
]);

const TYPED_LITERAL = new Set(['date', 'time', 'timestamp', 'timestamptz', 'interval']);

const JSON_OPERATORS = new Set(['->', '->>', '#>', '#>>', '@>', '<@', '?', '?|', '?&', '#-', '@?']);

/** a name followed by `(`: the end index after the call, when the name is `name` */
function callAt(
	t: readonly Tk[],
	at: number,
	name: string | string[]
): { args: Tk[][]; end: number } | undefined {
	const names = Array.isArray(name) ? name : [name];
	const w = word(t[at]);
	if (w === undefined || !names.includes(w) || !isOpen(t[at + 1])) return undefined;
	if (isSym(t[at - 1], '.')) return undefined;
	return callArgs(t, at + 1);
}

// #endregion

// #region the expression constructs

const expression: PgConstruct[] = [];

function expr(
	id: string,
	cases: PgCase[],
	match: PgConstruct['match'],
	rewrite: (t: readonly Tk[], at: number, end: number, ctx: PgContext) => Tk[]
): void {
	expression.push({ id, scope: 'expression', match, rewrite, cases });
}

// round() of a double precision argument rounds ties to even; SQLite rounds them away from zero.
// rewriteCasts runs first, so a float or numeric cast arrives as CAST(x AS REAL|NUMERIC).
/** the operand of a `CAST(operand AS REAL|NUMERIC)` argument, and which of the two it is */
function castOperand(arg: readonly Tk[]): { operand: Tk[]; kind: 'float' | 'exact' } | undefined {
	const n = arg.length;
	// -2.5::float8 is -(2.5::float8) in PostgreSQL, so the minus sits outside the cast
	if (isSym(arg[0], '-')) {
		const inner = castOperand(arg.slice(1));
		if (inner === undefined) return undefined;
		const operand = [
			mk('(', 'punct'),
			mk('-', 'operator', false),
			...inner.operand,
			mk(')', 'punct', false)
		];
		return { operand, kind: inner.kind };
	}
	if (n < 6 || word(arg[0]) !== 'cast' || !isOpen(arg[1]) || !isSym(arg[n - 1], ')'))
		return undefined;
	if (word(arg[n - 3]) !== 'as') return undefined;
	const target = word(arg[n - 2]);
	if (target === 'real') return { operand: arg.slice(2, n - 3), kind: 'float' };
	if (target === 'numeric') return { operand: arg.slice(2, n - 3), kind: 'exact' };
	return undefined;
}

const ROUND_FLOAT = (x: string) =>
	`(CASE WHEN ${x} IS NULL THEN NULL ELSE ROUND(${x}) - CASE WHEN ABS(${x} - CAST(${x} AS INTEGER)) = 0.5 AND ROUND(${x}) % 2 <> 0 THEN SIGN(${x}) ELSE 0 END END)`;

expr(
	'pg-round-float',
	[
		{ sql: 'SELECT round(2.5::float8) FROM t', becomes: `SELECT ${ROUND_FLOAT('2.5')} FROM t` },
		{
			sql: 'SELECT round(a::double precision) FROM t',
			becomes: `SELECT ${ROUND_FLOAT('a')} FROM t`
		}
	],
	(t, at) => {
		const call = callAt(t, at, 'round');
		if (call?.args.length !== 1) return undefined;
		const cast = castOperand(call.args[0] as Tk[]);
		return cast?.kind === 'float' ? call.end : undefined;
	},
	(t, at, _end, ctx) => {
		const call = callAt(t, at, 'round') as { args: Tk[][] };
		const cast = castOperand(call.args[0] as Tk[]) as { operand: Tk[] };
		const x = ctx.text(ctx.rewrite(cast.operand));
		return [mk(ROUND_FLOAT(x), 'identifier', t[at]?.ws ?? true)];
	}
);

expr(
	'pg-round-unknown',
	[{ sql: 'SELECT round(a) FROM t', becomes: 'SELECT round(a) FROM t' }],
	(t, at) => {
		const call = callAt(t, at, 'round');
		if (call?.args.length !== 1) return undefined;
		const cast = castOperand(call.args[0] as Tk[]);
		return cast?.kind === 'exact' || cast?.kind === 'float' ? undefined : call.end;
	},
	(t, at, _end, ctx) => keepCall(t, at, 'round', ctx)
);

const LIKE_ESCAPE = [mk('ESCAPE'), mk("'\\'", 'string')];

function likeRewrite(t: readonly Tk[], at: number, end: number, ctx: PgContext): Tk[] {
	const operand = ctx.rewrite(t.slice(at + 1, end) as Tk[]);
	const hasEscape = word(t[end]) === 'escape';
	ctx.note('pg-like-case');
	ctx.note('pg-like-escape');
	const out: Tk[] = [mk('LIKE', 'identifier', t[at]?.ws ?? true), ...operand];
	if (hasEscape) return out;
	return [...out, ...LIKE_ESCAPE];
}

const likeEnd = (t: readonly Tk[], at: number): number => {
	const end = operandEnd(t, at + 1);
	return word(t[end]) === 'escape' ? end : end;
};

expr(
	'pg-like-escape',
	[
		{
			sql: "SELECT a FROM t WHERE a LIKE 'x%'",
			becomes: "SELECT a FROM t WHERE a LIKE 'x%' ESCAPE '\\'"
		},
		{
			sql: "SELECT a FROM t WHERE a LIKE 'x!%' ESCAPE '!'",
			becomes: "SELECT a FROM t WHERE a LIKE 'x!%' ESCAPE '!'"
		}
	],
	(t, at) => (word(t[at]) === 'like' && !isSym(t[at - 1], '.') ? likeEnd(t, at) : undefined),
	likeRewrite
);

expr(
	'pg-ilike',
	[
		{
			sql: "SELECT a FROM t WHERE a ILIKE 'x%'",
			becomes: "SELECT a FROM t WHERE a LIKE 'x%' ESCAPE '\\'"
		}
	],
	(t, at) => (word(t[at]) === 'ilike' && word(t[at - 1]) !== 'not' ? likeEnd(t, at) : undefined),
	(t, at, end, ctx) => {
		ctx.note('pg-ilike');
		return likeRewrite(t, at, end, ctx);
	}
);

expr(
	'pg-not-ilike',
	[
		{
			sql: "SELECT a FROM t WHERE a NOT ILIKE 'x%'",
			becomes: "SELECT a FROM t WHERE a NOT LIKE 'x%' ESCAPE '\\'"
		}
	],
	(t, at) => (word(t[at]) === 'ilike' && word(t[at - 1]) === 'not' ? likeEnd(t, at) : undefined),
	(t, at, end, ctx) => {
		ctx.note('pg-not-ilike');
		return likeRewrite(t, at, end, ctx);
	}
);

expr(
	'pg-greatest-least',
	[
		{
			sql: 'SELECT GREATEST(a, 5) FROM t',
			becomes: 'SELECT max(coalesce(a, 5), coalesce(5, a)) FROM t'
		},
		{
			sql: 'SELECT LEAST(a, b, 3) FROM t',
			becomes: 'SELECT min(coalesce(a, b, 3), coalesce(b, a, 3), coalesce(3, a, b)) FROM t'
		}
	],
	(t, at) => callAt(t, at, ['greatest', 'least'])?.end,
	(t, at, _end, ctx) => {
		const call = callAt(t, at, ['greatest', 'least']) as { args: Tk[][]; end: number };
		const fn = word(t[at]) === 'greatest' ? 'max' : 'min';
		const args = call.args.map((a) => ctx.text(ctx.rewrite(a)));
		if (args.length === 1) return paren(ctx.rewrite(call.args[0] as Tk[]));
		const body = args
			.map((a, i) => `coalesce(${[a, ...args.filter((_, j) => j !== i)].join(', ')})`)
			.join(', ');
		return [mk(`${fn}(${body})`, 'identifier', t[at]?.ws ?? true)];
	}
);

const SESSION_FUNCTIONS = [
	'current_schema',
	'current_database',
	'current_user',
	'session_user',
	'version'
];
expr(
	'pg-session-functions',
	[
		{ sql: 'SELECT current_schema()', becomes: "SELECT 'public'" },
		{ sql: 'SELECT current_database()', becomes: "SELECT 'drupflare'" },
		{ sql: 'SELECT current_user', becomes: "SELECT 'drupflare'" }
	],
	(t, at) => {
		const w = word(t[at]);
		if (w === undefined || !SESSION_FUNCTIONS.includes(w) || isSym(t[at - 1], '.'))
			return undefined;
		if (isOpen(t[at + 1]) && isSym(t[at + 2], ')')) return at + 3;
		if ((w === 'current_user' || w === 'session_user') && !isOpen(t[at + 1])) return at + 1;
		return undefined;
	},
	(t, at, _end, ctx) => {
		const w = word(t[at]) as string;
		const s = ctx.state;
		const value =
			w === 'current_schema'
				? s.schema
				: w === 'current_database'
					? s.database
					: w === 'version'
						? `PostgreSQL ${s.serverVersion}`
						: s.user;
		return [str(value)].map((x) => ({ ...x, ws: t[at]?.ws ?? true }));
	}
);

const STRING_FORMS = [
	'substring',
	'position',
	'strpos',
	'left',
	'right',
	'char_length',
	'character_length',
	'string_agg',
	'ceiling'
];
expr(
	'pg-string-forms',
	[
		{
			sql: 'SELECT substring(a FROM 2 FOR 3) FROM t',
			becomes: 'SELECT substr(a, 2, 3) FROM t'
		},
		{ sql: "SELECT position('b' IN a) FROM t", becomes: "SELECT instr(a, 'b') FROM t" },
		{ sql: "SELECT string_agg(a, ',') FROM t", becomes: "SELECT group_concat(a, ',') FROM t" },
		{
			sql: 'SELECT left(a, 2), char_length(a) FROM t',
			becomes: 'SELECT substr(a, 1, 2), length(a) FROM t'
		}
	],
	(t, at) => callAt(t, at, STRING_FORMS)?.end,
	(t, at, _end, ctx) => {
		const call = callAt(t, at, STRING_FORMS) as { args: Tk[][]; end: number };
		const w = word(t[at]) as string;
		const ws = t[at]?.ws ?? true;
		const body = (a: Tk[][]) => a.map((x) => ctx.text(ctx.rewrite(x)));
		const sub = (fn: string, args: string[]) => [
			mk(`${fn}(${args.join(', ')})`, 'identifier', ws)
		];
		if (w === 'string_agg') return sub('group_concat', body(call.args));
		if (w === 'char_length' || w === 'character_length') return sub('length', body(call.args));
		if (w === 'ceiling') return sub('ceil', body(call.args));
		if (w === 'strpos') return sub('instr', body(call.args));
		if (w === 'left') {
			const [s, n] = body(call.args);
			return sub('substr', [s as string, '1', n as string]);
		}
		if (w === 'right') {
			const [s, n] = body(call.args);
			return sub('substr', [s as string, `-(${n})`]);
		}
		if (w === 'position') {
			// position(a IN b): one argument holding IN at depth 0
			const flat = call.args[0] as Tk[];
			const inAt = flat.findIndex(
				(x, i) =>
					word(x) === 'in' &&
					flat.slice(0, i).filter((y) => isSym(y, '(')).length ===
						flat.slice(0, i).filter((y) => isSym(y, ')')).length
			);
			if (inAt < 0) throw new PgRefusal('pg-unknown-statement', 'position needs IN', '42601');
			const a = ctx.text(ctx.rewrite(flat.slice(0, inAt)));
			const b = ctx.text(ctx.rewrite(flat.slice(inAt + 1)));
			return sub('instr', [b, a]);
		}
		// substring(x FROM a [FOR b]) or substring(x, a[, b])
		if (call.args.length === 1) {
			const flat = call.args[0] as Tk[];
			const fromAt = flat.findIndex((x) => word(x) === 'from');
			if (fromAt < 0)
				throw new PgRefusal('pg-unknown-statement', 'substring needs FROM', '42601');
			const forAt = flat.findIndex((x) => word(x) === 'for');
			if (word(flat[forAt + 1]) === undefined && forAt < 0 && false) return [];
			const x = ctx.text(ctx.rewrite(flat.slice(0, fromAt)));
			const a = ctx.text(ctx.rewrite(flat.slice(fromAt + 1, forAt < 0 ? undefined : forAt)));
			const out = [x, a];
			if (forAt >= 0) out.push(ctx.text(ctx.rewrite(flat.slice(forAt + 1))));
			return sub('substr', out);
		}
		return sub('substr', body(call.args));
	}
);

expr(
	'pg-random',
	[
		{
			sql: 'SELECT RANDOM()',
			becomes: 'SELECT ((random() + 9223372036854775808) / 18446744073709551616.0)'
		},
		{
			sql: 'SELECT rand()',
			becomes: 'SELECT ((random() + 9223372036854775808) / 18446744073709551616.0)'
		}
	],
	(t, at) =>
		isOpen(t[at + 1]) &&
		(word(t[at]) === 'random' || word(t[at]) === 'rand') &&
		isSym(t[at + 2], ')')
			? at + 3
			: undefined,
	(t, at) => [
		mk(
			'((random() + 9223372036854775808) / 18446744073709551616.0)',
			'identifier',
			t[at]?.ws ?? true
		)
	]
);

/** a call of a function that keeps its name: the arguments are rewritten and the call is re-emitted */
function keepCall(t: readonly Tk[], at: number, name: string, ctx: PgContext): Tk[] {
	const call = callAt(t, at, name) as { args: Tk[][]; end: number };
	const args = call.args.map((a) => ctx.text(ctx.rewrite(a)));
	return [mk(`${name}(${args.join(', ')})`, 'identifier', t[at]?.ws ?? true)];
}

for (const name of ['lower', 'length', 'coalesce', 'substr']) {
	const id = `pg-${name}`;
	const sql =
		name === 'lower'
			? 'SELECT lower(a) FROM t'
			: name === 'length'
				? 'SELECT length(a) FROM t'
				: name === 'coalesce'
					? "SELECT coalesce(a, 'x') FROM t"
					: 'SELECT substr(a, 1, 2) FROM t';
	expr(
		id,
		[{ sql, becomes: sql }],
		(t, at) => callAt(t, at, name)?.end,
		(t, at, _end, ctx) => keepCall(t, at, name, ctx)
	);
}

expr(
	'pg-log',
	[
		{
			sql: 'SELECT floor(log(10, 1000)) FROM t',
			becomes: 'SELECT floor(log10(1000)) FROM t'
		},
		{ sql: 'SELECT log(2, 8) FROM t', becomes: 'SELECT log(2, 8) FROM t' }
	],
	(t, at) => callAt(t, at, 'log')?.end,
	(t, at, _end, ctx) => {
		const call = callAt(t, at, 'log') as { args: Tk[][]; end: number };
		const ws = t[at]?.ws ?? true;
		if (call.args.length === 2 && ctx.text(ctx.rewrite(call.args[0] as Tk[])) === '10') {
			return [mk(`log10(${ctx.text(ctx.rewrite(call.args[1] as Tk[]))})`, 'identifier', ws)];
		}
		if (call.args.length === 0 || call.args.length > 2) {
			throw new PgRefusal('pg-unknown-statement', 'log takes one or two arguments', '42883');
		}
		return keepCall(t, at, 'log', ctx);
	}
);

expr(
	'pg-now',
	[{ sql: 'SELECT now() FROM t', becomes: 'SELECT CURRENT_TIMESTAMP FROM t' }],
	(t, at) =>
		word(t[at]) === 'now' && isOpen(t[at + 1]) && isSym(t[at + 2], ')') ? at + 3 : undefined,
	(t, at) => [mk('CURRENT_TIMESTAMP', 'identifier', t[at]?.ws ?? true)]
);

expr(
	'pg-is-distinct-from',
	[
		{
			sql: 'SELECT a FROM t WHERE a IS DISTINCT FROM b',
			becomes: 'SELECT a FROM t WHERE a IS NOT b'
		},
		{
			sql: 'SELECT a FROM t WHERE a IS NOT DISTINCT FROM b',
			becomes: 'SELECT a FROM t WHERE a IS b'
		}
	],
	(t, at) => {
		if (word(t[at]) !== 'is') return undefined;
		if (word(t[at + 1]) === 'distinct' && word(t[at + 2]) === 'from') return at + 3;
		if (
			word(t[at + 1]) === 'not' &&
			word(t[at + 2]) === 'distinct' &&
			word(t[at + 3]) === 'from'
		) {
			return at + 4;
		}
		return undefined;
	},
	(t, at, end) => [mk(end - at === 3 ? 'IS NOT' : 'IS', 'identifier', t[at]?.ws ?? true)]
);

function refuseOperator(id: string, reason: string, ops: (tok: Tk) => boolean, sqlstate = '0A000') {
	expr(
		id,
		[],
		(t, at) => (t[at] !== undefined && ops(t[at] as Tk) ? at + 1 : undefined),
		(t, at) => {
			throw new PgRefusal(id, `operator ${(t[at] as Tk).text}`, sqlstate);
		}
	);
	void reason;
}

refuseOperator(
	'pg-regex-operator',
	'',
	(x) => x.type === 'operator' && ['~', '~*', '!~', '!~*'].includes(x.text)
);
refuseOperator('pg-json-operator', '', (x) => x.type === 'operator' && JSON_OPERATORS.has(x.text));
refuseOperator('pg-fulltext', '', (x) => x.type === 'operator' && x.text === '@@');
refuseOperator(
	'pg-array',
	'',
	(x) =>
		(x.type === 'operator' && x.text === '&&') ||
		(x.type === 'error' && (x.text === '[' || x.text === ']'))
);
refuseOperator(
	'pg-distance-shape',
	'',
	(x) => x.type === 'operator' && ['<->', '<=>', '<#>'].includes(x.text)
);

expression.push({
	id: 'pg-array',
	scope: 'expression',
	match: (t, at) => {
		const w = word(t[at]);
		if (w === 'array' && (isSym(t[at + 1], '(') || t[at + 1]?.text === '[')) return at + 1;
		if (w !== undefined && ['any', 'some', 'all'].includes(w) && isOpen(t[at + 1]))
			return at + 1;
		return undefined;
	},
	rewrite: (t, at) => {
		throw new PgRefusal('pg-array', (t[at] as Tk).text, '0A000');
	},
	cases: []
});

expression.push({
	id: 'pg-fulltext',
	scope: 'expression',
	match: (t, at) => {
		const w = word(t[at]);
		return w !== undefined && FUNCTION_REFUSALS[w] === 'pg-fulltext' && !isSym(t[at - 1], '.')
			? at + 1
			: undefined;
	},
	rewrite: (t, at) => {
		throw new PgRefusal('pg-fulltext', (t[at] as Tk).text, '0A000');
	},
	cases: []
});

expression.push({
	id: 'pg-datetime',
	scope: 'expression',
	match: (t, at) => {
		const w = word(t[at]);
		if (w === undefined || isSym(t[at - 1], '.')) return undefined;
		if (BARE_DATETIME.has(w)) return at + 1;
		if (FUNCTION_REFUSALS[w] === 'pg-datetime' && isOpen(t[at + 1])) return at + 1;
		if (TYPED_LITERAL.has(w) && t[at + 1]?.type === 'string') return at + 1;
		return undefined;
	},
	rewrite: (t, at) => {
		throw new PgRefusal('pg-datetime', (t[at] as Tk).text, '0A000');
	},
	cases: []
});

expression.push({
	id: 'pg-array',
	scope: 'expression',
	match: (t, at) => {
		const w = word(t[at]);
		return w !== undefined && FUNCTION_REFUSALS[w] === 'pg-array' && isOpen(t[at + 1])
			? at + 1
			: undefined;
	},
	rewrite: (t, at) => {
		throw new PgRefusal('pg-array', `${(t[at] as Tk).text}()`, '0A000');
	},
	cases: []
});

expression.push({
	id: 'pg-catalog-unsupported',
	scope: 'expression',
	match: (t, at) => {
		const w = word(t[at]);
		return w !== undefined &&
			FUNCTION_REFUSALS[w] === 'pg-catalog-unsupported' &&
			isOpen(t[at + 1])
			? at + 1
			: undefined;
	},
	rewrite: (t, at) => {
		throw new PgRefusal('pg-catalog-unsupported', `${(t[at] as Tk).text}()`, '0A000');
	},
	cases: []
});

expr(
	'pg-collate',
	[
		{
			sql: 'SELECT a FROM t ORDER BY a COLLATE "C"',
			becomes: 'SELECT a FROM t ORDER BY a COLLATE BINARY NULLS LAST'
		},
		{ sql: 'SELECT a FROM t ORDER BY a COLLATE "en_US"', becomes: { sqlstate: '0A000' } }
	],
	(t, at) => (word(t[at]) === 'collate' && t[at + 1] !== undefined ? at + 2 : undefined),
	(t, at) => {
		const name = identText(t[at + 1] as Tk);
		if (name === 'C' || name === 'POSIX')
			return [mk('COLLATE', 'identifier', t[at]?.ws ?? true), mk('BINARY')];
		if (name === 'default') return [];
		throw new PgRefusal('pg-collate', `collation "${name}"`, '0A000');
	}
);

expr(
	'pg-pg-get-serial-sequence',
	[
		{
			sql: "SELECT pg_get_serial_sequence('t', 'id')",
			becomes: 'a lookup of the sequence name in the stored schema'
		}
	],
	(t, at) => callAt(t, at, 'pg_get_serial_sequence')?.end,
	(t, at, _end, ctx) => {
		const call = callAt(t, at, 'pg_get_serial_sequence') as { args: Tk[][]; end: number };
		if (call.args.length !== 2)
			throw new PgRefusal('pg-unknown-statement', 'two arguments', '42883');
		const a = ctx.text(ctx.rewrite(call.args[0] as Tk[]));
		const b = ctx.text(ctx.rewrite(call.args[1] as Tk[]));
		const rows: string[] = [];
		for (const table of ctx.state.db.catalog.values()) {
			const serial = table.columns.find((c) => c.serial === true);
			if (serial !== undefined) {
				rows.push(
					`(${encodeSqliteString(table.name)}, ${encodeSqliteString(serial.name)}, ${encodeSqliteString(`${ctx.state.schema}.${sequenceName(table.name, serial.name)}`)})`
				);
			}
		}
		if (rows.length === 0) return [mk('NULL', 'identifier', t[at]?.ws ?? true)];
		const stripped = `replace(replace(lower(${a}), '"', ''), '${ctx.state.schema}.', '')`;
		return [
			mk(
				`(SELECT s FROM (WITH v(t, c, s) AS (VALUES ${rows.join(', ')}) SELECT * FROM v) WHERE t = ${stripped} AND c = lower(${b}))`,
				'identifier',
				t[at]?.ws ?? true
			)
		];
	}
);

expr(
	'pg-format-type',
	[
		{
			sql: 'SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef',
			becomes:
				'SELECT adbin FROM (SELECT NULL AS adrelid, NULL AS adnum, NULL AS adbin WHERE 0) AS pg_attrdef'
		}
	],
	(t, at) => callAt(t, at, ['format_type', 'pg_get_expr'])?.end,
	(t, at, _end, ctx) => {
		const call = callAt(t, at, ['format_type', 'pg_get_expr']) as { args: Tk[][]; end: number };
		const ws = t[at]?.ws ?? true;
		if (word(t[at]) === 'pg_get_expr') {
			return ctx.rewrite(call.args[0] as Tk[]).map((x, i) => (i === 0 ? { ...x, ws } : x));
		}
		const first = call.args[0] as Tk[];
		const second = call.args[1] as Tk[];
		const lastOf = (x: Tk[]) => x[x.length - 1];
		if (word(lastOf(first)) === 'atttypid' && word(lastOf(second)) === 'atttypmod') {
			const qualifier = first.slice(0, -1);
			return [
				...qualifier.map((x, i) => (i === 0 ? { ...x, ws } : x)),
				mk('cfw_type', 'identifier', false)
			];
		}
		const oid = ctx.text(ctx.rewrite(first));
		const mod = ctx.text(ctx.rewrite(second));
		return [mk(formatTypeExpr(oid, mod), 'identifier', ws)];
	}
);

const ALIAS_ENDERS = new Set([
	'where',
	'group',
	'order',
	'limit',
	'offset',
	'having',
	'join',
	'left',
	'right',
	'inner',
	'full',
	'cross',
	'natural',
	'on',
	'using',
	'union',
	'intersect',
	'except',
	'returning',
	'window',
	'for',
	'fetch',
	'as'
]);

function catalogConstruct(
	id: string,
	schema: 'information_schema' | 'pg_catalog',
	names: string[],
	cases: PgCase[]
): void {
	const relationAt = (
		t: readonly Tk[],
		at: number
	): { schema: string | undefined; name: string; end: number } | undefined => {
		const w = word(t[at]);
		if (w === undefined || isSym(t[at - 1], '.')) return undefined;
		const prev = word(t[at - 1]);
		const fromLike =
			prev === 'from' ||
			prev === 'join' ||
			isSym(t[at - 1], ',') ||
			prev === 'only' ||
			prev === 'update' ||
			prev === 'into';
		if (w === 'information_schema' || w === 'pg_catalog') {
			if (!isSym(t[at + 1], '.') || word(t[at + 2]) === undefined) return undefined;
			return { schema: w, name: word(t[at + 2]) as string, end: at + 3 };
		}
		if (w.startsWith('pg_') && fromLike) return { schema: undefined, name: w, end: at + 1 };
		return undefined;
	};
	expression.push({
		id,
		scope: 'expression',
		match: (t, at) => {
			const r = relationAt(t, at);
			if (r === undefined) return undefined;
			if (
				schema === 'information_schema'
					? r.schema !== 'information_schema'
					: r.schema === 'information_schema'
			) {
				return undefined;
			}
			return names.includes(r.name) ? r.end : undefined;
		},
		rewrite: (t, at, end, ctx) => {
			const r = relationAt(t, at) as {
				schema: string | undefined;
				name: string;
				end: number;
			};
			const sql = catalogRelation(r.schema, r.name, ctx.state);
			if (sql === undefined) throw new PgRefusal(id, `relation ${r.name}`, '0A000');
			const next = t[end];
			const aliased =
				next !== undefined &&
				next.type === 'identifier' &&
				!ALIAS_ENDERS.has(next.text.toLowerCase());
			const asAlias = word(next) === 'as';
			const out = [mk(sql, 'identifier', t[at]?.ws ?? true)];
			if (!aliased && !asAlias) out.push(mk('AS'), mk(r.name));
			return out;
		},
		cases
	});
}

catalogConstruct(
	'pg-information-schema-tables',
	'information_schema',
	['tables', 'schemata'],
	[
		{
			sql: 'SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = $1',
			becomes:
				"SELECT table_name FROM (SELECT NULL AS table_catalog, NULL AS table_schema, NULL AS table_name, NULL AS table_type, NULL AS is_insertable_into WHERE 0) AS tables WHERE table_schema = 'public' AND table_type = ?1"
		}
	]
);
catalogConstruct(
	'pg-information-schema-columns',
	'information_schema',
	['columns'],
	[
		{
			sql: 'SELECT column_name FROM information_schema.columns WHERE table_name = $1',
			becomes:
				'SELECT column_name FROM (SELECT NULL AS table_catalog, NULL AS table_schema, NULL AS table_name, NULL AS column_name, NULL AS ordinal_position, NULL AS column_default, NULL AS is_nullable, NULL AS data_type, NULL AS character_maximum_length, NULL AS numeric_precision, NULL AS numeric_scale, NULL AS udt_name WHERE 0) AS columns WHERE table_name = ?1'
		}
	]
);
catalogConstruct(
	'pg-pg-tables',
	'pg_catalog',
	['pg_tables'],
	[
		{
			sql: 'SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2',
			becomes:
				'SELECT 1 FROM (SELECT NULL AS schemaname, NULL AS tablename, NULL AS tableowner, NULL AS hasindexes WHERE 0) AS pg_tables WHERE schemaname = ?1 AND tablename = ?2'
		}
	]
);
catalogConstruct(
	'pg-pg-indexes',
	'pg_catalog',
	['pg_indexes'],
	[
		{
			sql: 'SELECT indexname FROM pg_catalog.pg_indexes WHERE tablename = $1',
			becomes:
				'SELECT indexname FROM (SELECT NULL AS schemaname, NULL AS tablename, NULL AS indexname, NULL AS indexdef WHERE 0) AS pg_indexes WHERE tablename = ?1'
		}
	]
);
catalogConstruct(
	'pg-pg-attribute',
	'pg_catalog',
	['pg_class', 'pg_namespace', 'pg_attribute', 'pg_attrdef'],
	[
		{
			sql: 'SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND NOT attisdropped',
			becomes:
				'SELECT attname FROM (SELECT NULL AS attrelid, NULL AS attname, NULL AS attnum, NULL AS atttypid, NULL AS atttypmod, NULL AS attisdropped, NULL AS attnotnull, NULL AS cfw_type WHERE 0) AS pg_attribute WHERE attrelid = NULL AND NOT attisdropped'
		}
	]
);
catalogConstruct(
	'pg-pg-extension',
	'pg_catalog',
	['pg_available_extensions', 'pg_extension'],
	[
		{
			sql: 'SELECT installed_version FROM pg_available_extensions WHERE name = $1',
			becomes:
				'SELECT installed_version FROM (SELECT NULL AS name, NULL AS default_version, NULL AS installed_version, NULL AS comment WHERE 0) AS pg_available_extensions WHERE name = ?1'
		}
	]
);
catalogConstruct('pg-pg-proc-read', 'pg_catalog', ['pg_proc'], []);
catalogConstruct(
	'pg-catalog-unsupported',
	'pg_catalog',
	[...REFUSED_CATALOG_RELATIONS].filter((n) => n !== 'pg_proc'),
	[{ sql: 'SELECT conname FROM pg_constraint', becomes: { sqlstate: '0A000' } }]
);
void CATALOG_RELATIONS;

/** every expression construct, in the order they are tried */
export const EXPRESSION_CONSTRUCTS: readonly PgConstruct[] = expression;

/** the expression pass: tries every construct at every token, left to right */
export function rewriteExpressions(t: Tk[], ctx: PgContext): Tk[] {
	const out: Tk[] = [];
	for (let i = 0; i < t.length;) {
		let matched = false;
		for (const c of EXPRESSION_CONSTRUCTS) {
			const end = c.match(t, i, ctx);
			if (end === undefined) continue;
			ctx.note(c.id);
			out.push(...(c.rewrite(t, i, end, ctx) as Tk[]));
			i = end;
			matched = true;
			break;
		}
		if (!matched) out.push(t[i++] as Tk);
	}
	return out;
}

// #endregion

// #region statement constructs

const statements: PgConstruct[] = [];

function statement(
	id: string,
	cases: PgCase[],
	match: (t: readonly Tk[]) => boolean,
	plan: (t: readonly Tk[], ctx: PgContext) => PgPlan
): void {
	statements.push({
		id,
		scope: 'statement',
		match: (t, _at) => (match(t) ? t.length : undefined),
		rewrite: (t, _at, _end, ctx) => plan(t, ctx),
		cases
	});
}

const refusal = (id: string, sqlstate: string, message: string): PgPlan => ({
	kind: 'error',
	sqlstate,
	message,
	refused: id
});

statement(
	'pg-create-extension',
	[
		{ sql: 'CREATE EXTENSION IF NOT EXISTS hstore', becomes: { sqlstate: '0A000' } },
		{ sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm', becomes: 'CREATE EXTENSION' }
	],
	(t) => word(t[0]) === 'create' && word(t[1]) === 'extension',
	(t, ctx) => {
		let i = 2;
		if (word(t[i]) === 'if') i += 3;
		const name = t[i] === undefined ? '' : identText(t[i] as Tk);
		if (name === 'pg_trgm') {
			ctx.note('pg-create-extension-trgm');
			return { kind: 'local', tag: 'CREATE EXTENSION', effect: { extensions: [name] } };
		}
		return refusal(
			'pg-create-extension',
			'0A000',
			`extension "${name}" is not supported: this server has no extensions, so the requirement check reports it as absent`
		);
	}
);

const FUNCTION_KINDS = new Set([
	'function',
	'procedure',
	'trigger',
	'aggregate',
	'operator',
	'type',
	'domain',
	'view',
	'schema',
	'database',
	'role',
	'user',
	'rule',
	'policy',
	'cast',
	'collation',
	'language',
	'publication',
	'subscription',
	'tablespace',
	'materialized',
	'event',
	'foreign',
	'server',
	'text',
	'extension'
]);

statement(
	'pg-create-function',
	[
		{
			sql: 'CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql',
			becomes: { sqlstate: '0A000' }
		},
		{
			sql: 'CREATE OR REPLACE FUNCTION "rand"() RETURNS double precision AS $$ SELECT random() $$ LANGUAGE sql',
			becomes: 'CREATE FUNCTION'
		},
		{ sql: 'CREATE DATABASE other', becomes: { sqlstate: '0A000' } }
	],
	(t) => {
		const w0 = word(t[0]);
		if (w0 !== 'create' && w0 !== 'alter' && w0 !== 'drop') return false;
		if (w0 === 'alter' && word(t[1]) === 'database') return false;
		let i = 1;
		if (w0 === 'create' && word(t[i]) === 'or' && word(t[i + 1]) === 'replace') i += 2;
		if (word(t[i]) === 'temporary' || word(t[i]) === 'temp' || word(t[i]) === 'unlogged') {
			return word(t[i + 1]) === 'view';
		}
		const kind = word(t[i]);
		return kind !== undefined && FUNCTION_KINDS.has(kind);
	},
	(t, ctx) => {
		const kind = word(t[word(t[1]) === 'or' ? 3 : 1]) ?? '';
		const name = t[4] === undefined ? undefined : identText(t[4] as Tk);
		if (
			kind === 'function' &&
			word(t[1]) === 'or' &&
			word(t[2]) === 'replace' &&
			name !== undefined &&
			HOST_FUNCTIONS.includes(name)
		) {
			ctx.note('pg-host-function');
			return { kind: 'local', tag: 'CREATE FUNCTION' };
		}
		return refusal(
			'pg-create-function',
			'0A000',
			`${(t[0] as Tk).text.toUpperCase()} ${kind.toUpperCase()} is not supported: no functions, procedural languages, views, schemas or roles`
		);
	}
);

statement(
	'pg-create-sequence',
	[{ sql: 'CREATE SEQUENCE s OWNED BY t.id', becomes: { sqlstate: '0A000' } }],
	(t) => ['create', 'alter', 'drop'].includes(word(t[0]) ?? '') && word(t[1]) === 'sequence',
	() =>
		refusal(
			'pg-create-sequence',
			'0A000',
			'sequences exist only as the counter of a serial column, which CREATE TABLE makes'
		)
);

statement(
	'pg-do-block',
	[{ sql: 'DO $$ BEGIN PERFORM 1; END $$', becomes: { sqlstate: '0A000' } }],
	(t) => word(t[0]) === 'do' || word(t[0]) === 'call',
	() => refusal('pg-do-block', '0A000', 'PL/pgSQL is not supported')
);

statement(
	'pg-listen-notify',
	[{ sql: 'LISTEN chan', becomes: { sqlstate: '0A000' } }],
	(t) => ['listen', 'unlisten', 'notify'].includes(word(t[0]) ?? ''),
	() => refusal('pg-listen-notify', '0A000', 'LISTEN and NOTIFY are not supported')
);

statement(
	'pg-copy',
	[{ sql: 'COPY t FROM STDIN', becomes: { sqlstate: '0A000' } }],
	(t) => word(t[0]) === 'copy',
	() => refusal('pg-copy', '0A000', 'COPY is not supported')
);

statement(
	'pg-lock-table',
	[{ sql: 'LOCK TABLE t IN EXCLUSIVE MODE', becomes: { sqlstate: '0A000' } }],
	(t) => word(t[0]) === 'lock',
	() =>
		refusal(
			'pg-lock-table',
			'0A000',
			'LOCK TABLE is not supported yet: it waits on the LOCK TABLES owner model'
		)
);

const ADVISORY = [
	'pg_advisory_lock',
	'pg_advisory_unlock',
	'pg_try_advisory_lock',
	'pg_advisory_xact_lock',
	'pg_advisory_unlock_all'
];

const advisoryCall = (t: readonly Tk[]) =>
	word(t[0]) === 'select' && ADVISORY.includes(word(t[1]) ?? '') && isOpen(t[2]);

statement(
	'pg-advisory-lock',
	[
		{ sql: 'SELECT pg_advisory_lock(1)', becomes: 'SELECT pg_advisory_lock' },
		{ sql: 'SELECT pg_advisory_xact_lock(1)', becomes: { sqlstate: '0A000' } }
	],
	advisoryCall,
	(t) => {
		const name = word(t[1]) as string;
		if (name === 'pg_advisory_xact_lock' || name === 'pg_advisory_unlock_all') {
			return refusal(
				'pg-advisory-lock',
				'0A000',
				`${name} is not supported: only session locks are held here`
			);
		}
		const { args } = callArgs(t, 2);
		const keys = args.map((a) =>
			a.length === 1 && a[0]?.type === 'number' ? (a[0] as Tk).text : undefined
		);
		if (keys.some((k) => k === undefined)) {
			return refusal(
				'pg-advisory-lock',
				'0A000',
				'an advisory lock key must be an integer literal'
			);
		}
		const op =
			name === 'pg_advisory_unlock' || name === 'pg_advisory_unlock_all'
				? 'unlock'
				: name === 'pg_try_advisory_lock'
					? 'try-lock'
					: 'lock';
		return { kind: 'advisory', op, key: keys.join(':'), name };
	}
);

statement(
	'pg-setseed',
	[{ sql: 'SELECT setseed(0.5)', becomes: 'SELECT setseed' }],
	(t) => word(t[0]) === 'select' && word(t[1]) === 'setseed' && isOpen(t[2]),
	(t, ctx) => {
		ctx.note('pg-setseed');
		const call = callArgs(t, 2);
		if (call.args.length !== 1 || call.end !== t.length) {
			throw new PgRefusal('pg-setseed', 'setseed takes one argument', '42883');
		}
		return {
			kind: 'local',
			tag: 'SELECT 1',
			result: { columns: [{ name: 'setseed', oid: 2278 }], rows: [[null]] }
		};
	}
);

statement(
	'pg-json-typeof',
	[{ sql: "SELECT json_typeof('1')", becomes: 'SELECT json_typeof' }],
	(t) => word(t[0]) === 'select' && word(t[1]) === 'json_typeof' && isOpen(t[2]),
	(t, ctx) => {
		ctx.note('pg-json-typeof');
		const call = callArgs(t, 2);
		const only =
			call.args.length === 1 && call.args[0]?.length === 1 ? call.args[0][0] : undefined;
		if (only?.type !== 'string' || call.end !== t.length) {
			throw new PgRefusal(
				'pg-unknown-statement',
				'json_typeof takes one string literal',
				'0A000'
			);
		}
		let value: unknown;
		try {
			value = JSON.parse(pgStringValue(only.text));
		} catch {
			throw new PgRefusal(
				'pg-unknown-statement',
				'json_typeof of text that is not JSON',
				'22P02'
			);
		}
		const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
		return {
			kind: 'local',
			tag: 'SELECT 1',
			result: { columns: [{ name: 'json_typeof', oid: 25 }], rows: [[kind]] }
		};
	}
);

const SEQUENCE_FUNCTIONS = ['nextval', 'currval', 'lastval', 'setval'];

function seqArg(tokens: Tk[]): SeqArg {
	const only = tokens.length === 1 ? (tokens[0] as Tk) : undefined;
	if (only?.type === 'string') return { kind: 'literal', value: pgStringValue(only.text) };
	if (only?.type === 'parameter') return { kind: 'param', index: Number(only.text.slice(1)) };
	if (word(tokens[0]) === 'pg_get_serial_sequence' && isOpen(tokens[1])) {
		const call = callArgs(tokens, 1);
		if (call.args.length === 2 && call.end === tokens.length) {
			return {
				kind: 'serial-of',
				table: seqArg(call.args[0] as Tk[]),
				column: seqArg(call.args[1] as Tk[])
			};
		}
	}
	// 'name'::regclass
	if (
		tokens.length >= 3 &&
		tokens[0]?.type === 'string' &&
		isSym(tokens[1], '::') &&
		word(tokens[2]) === 'regclass'
	) {
		return { kind: 'literal', value: pgStringValue((tokens[0] as Tk).text) };
	}
	throw new PgRefusal(
		'pg-sequence-function',
		'a sequence name that is not a literal or a parameter',
		'0A000'
	);
}

statement(
	'pg-sequence-function',
	[
		{
			sql: "SELECT nextval('t_id_seq')",
			becomes: 'a sequence plan that reads and writes sqlite_sequence'
		}
	],
	(t) => word(t[0]) === 'select' && SEQUENCE_FUNCTIONS.includes(word(t[1]) ?? '') && isOpen(t[2]),
	(t, ctx) => {
		const op = word(t[1]) as PgPlan extends infer P
			? P extends { kind: 'sequence'; op: infer O }
				? O
				: never
			: never;
		const call = callArgs(t, 2);
		const rest = t.slice(call.end);
		const alias = rest.length === 0 ? undefined : rest;
		const name = op as string;
		let aliasName = name;
		let tail = rest;
		if (word(rest[0]) === 'as' && rest[1] !== undefined) {
			aliasName = identText(rest[1] as Tk);
			tail = rest.slice(2);
		}
		void alias;
		if (op === 'setval') {
			if (call.args.length < 2 || call.args.length > 3) {
				throw new PgRefusal(
					'pg-sequence-function',
					'setval takes two or three arguments',
					'42883'
				);
			}
			const args = [seqArg(call.args[0] as Tk[])];
			let isCalled = true;
			if (call.args[2] !== undefined) {
				const flag = word((call.args[2] as Tk[])[0]);
				if (flag === 'false') isCalled = false;
				else if (flag !== 'true') {
					throw new PgRefusal(
						'pg-sequence-function',
						'is_called must be true or false',
						'0A000'
					);
				}
			}
			// the value to set is computed by a SELECT over whatever follows the call
			const select = [mk('SELECT', 'identifier', false), ...(call.args[1] as Tk[]), ...tail];
			const rewritten = ctx.rewrite(select);
			const step = { sql: ctx.text(rewritten), uses: ctx.params.max };
			return {
				kind: 'sequence',
				op: 'setval',
				args,
				compute: step,
				params: ctx.params.max,
				isCalled,
				name: aliasName
			};
		}
		if (tail.length > 0) {
			throw new PgRefusal('pg-sequence-function', `${name}() with a FROM clause`, '0A000');
		}
		const args = call.args.map((a) => seqArg(a));
		if (op === 'lastval' && args.length > 0) {
			throw new PgRefusal('pg-sequence-function', 'lastval takes no argument', '42883');
		}
		return { kind: 'sequence', op, args, params: 0, name: aliasName };
	}
);

/** every statement construct */
export const STATEMENT_CONSTRUCTS: readonly PgConstruct[] = statements;

/** the first statement construct that matches, or undefined */
export function matchStatement(t: readonly Tk[]): PgConstruct | undefined {
	return statements.find((c) => c.match(t, 0, undefined as never) !== undefined);
}

/** every construct, for the pairing test */
export const ALL_CONSTRUCTS: readonly PgConstruct[] = [...expression, ...statements];

// #endregion

void typeInfo;
