import { tokenize, type Token } from '../lexer';
import { encodeSqliteString } from '../literal';
import { PgRefusal } from './pg-classes';
import {
	callArgs,
	emitText,
	isSym,
	matchStatement,
	mk,
	rewriteCasts,
	rewriteExpressions,
	toTk,
	word,
	type PgContext,
	type Tk
} from './pg-constructs';
import {
	Cursor,
	columnSql,
	createTableSql,
	identText,
	parseTableBody,
	parseType,
	quoteName,
	schemaToJson,
	sequenceName,
	splitItems,
	typeInfo,
	type DdlHooks,
	type PgColumn,
	type PgIndex,
	type PgTableSchema
} from './pg-ddl';
import { planVector } from './pg-plan-vector';
import type { PgPlan, PgState, PgStep, PgTranslation, ReplyColumn } from './pg-state';

const META_TABLE = 'cfw_pg_schema';

/** the SQLite statement that makes the table the catalog is stored in */
export const META_DDL = `CREATE TABLE IF NOT EXISTS ${META_TABLE} (name TEXT PRIMARY KEY, def TEXT NOT NULL)`;

/** the name of the table that holds the stored definitions */
export const META_TABLE_NAME = META_TABLE;

// #region token passes

/** drops `public.` and `pg_catalog.` in front of a name, which SQLite does not have */
export function dropQualifiers(t: Tk[], schema = 'public'): Tk[] {
	const out: Tk[] = [];
	for (let i = 0; i < t.length; i++) {
		const tok = t[i] as Tk;
		const isSchema =
			(tok.type === 'identifier' && tok.text.toLowerCase() === schema) ||
			(tok.type === 'quoted_identifier' && identText(tok) === schema);
		if (
			isSchema &&
			isSym(t[i + 1], '.') &&
			['identifier', 'quoted_identifier'].includes(
				(t[i + 2] as Tk | undefined)?.type ?? ''
			) &&
			!isSym(t[i - 1], '.')
		) {
			const next = t[i + 2] as Tk;
			out.push({ ...next, ws: tok.ws });
			i += 2;
			continue;
		}
		if (
			word(tok) === 'pg_catalog' &&
			isSym(t[i + 1], '.') &&
			t[i + 2]?.type === 'identifier' &&
			isSym(t[i + 3], '(') &&
			!isSym(t[i - 1], '.')
		) {
			out.push({ ...(t[i + 2] as Tk), ws: tok.ws });
			i += 2;
			continue;
		}
		out.push(tok);
	}
	return out;
}

const ORDER_ENDERS = new Set([
	'limit',
	'offset',
	'fetch',
	'for',
	'union',
	'intersect',
	'except',
	'returning',
	'window'
]);

/** adds the NULLS placement PostgreSQL has by default, which SQLite reverses */
export function orderByNulls(t: Tk[], ctx: Pick<PgContext, 'note'>): Tk[] {
	const out: Tk[] = [];
	for (let i = 0; i < t.length; i++) {
		out.push(t[i] as Tk);
		if (word(t[i]) !== 'order' || word(t[i + 1]) !== 'by') continue;
		out.push(t[i + 1] as Tk);
		i += 2;
		let depth = 0;
		let start = i;
		const flush = (end: number) => {
			const item = t.slice(start, end);
			out.push(...item);
			const lastWords = item.map((x) => word(x));
			const hasNulls = lastWords.includes('nulls');
			if (!hasNulls && item.length > 0) {
				const desc = lastWords[lastWords.length - 1] === 'desc';
				out.push(mk('NULLS'), mk(desc ? 'FIRST' : 'LAST'));
				ctx.note('pg-nulls-ordering');
			}
		};
		for (; i < t.length; i++) {
			const tok = t[i] as Tk;
			if (isSym(tok, '(')) depth++;
			else if (isSym(tok, ')')) {
				if (depth === 0) break;
				depth--;
			} else if (depth === 0) {
				const w = word(tok);
				if (isSym(tok, ';') || (w !== undefined && ORDER_ENDERS.has(w))) break;
				if (isSym(tok, ',')) {
					flush(i);
					out.push(tok);
					start = i + 1;
				}
			}
		}
		flush(i);
		i--;
	}
	return out;
}

/** LIMIT -1 for an OFFSET with no LIMIT, and for LIMIT ALL, which SQLite spells differently */
export function limitForms(t: Tk[], ctx: Pick<PgContext, 'note'>): Tk[] {
	const out: Tk[] = [];
	const sawLimit: boolean[] = [false];
	for (let i = 0; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) sawLimit.push(false);
		else if (isSym(tok, ')')) sawLimit.pop();
		else {
			const w = word(tok);
			const top = sawLimit.length - 1;
			if (w === 'select' || w === 'union' || w === 'intersect' || w === 'except')
				sawLimit[top] = false;
			if (w === 'limit') {
				sawLimit[top] = true;
				const next = t[i + 1];
				if (word(next) === 'all' || word(next) === 'null') {
					ctx.note('pg-limit-all');
					out.push(tok, mk('-1', 'number'));
					i++;
					continue;
				}
			} else if (w === 'offset' && !sawLimit[top] && !isSym(t[i - 1], '.')) {
				ctx.note('pg-offset-without-limit');
				out.push(mk('LIMIT', 'identifier', tok.ws), mk('-1', 'number'));
				sawLimit[top] = true;
				out.push({ ...tok, ws: true });
				continue;
			}
		}
		out.push(tok);
	}
	return out;
}

/** drops a trailing FOR UPDATE and its relatives; row locks do not exist here */
export function dropLockClause(t: Tk[], ctx: Pick<PgContext, 'note'>): Tk[] {
	const out: Tk[] = [];
	for (let i = 0; i < t.length; i++) {
		const w = word(t[i]);
		if (w === 'for') {
			const n = word(t[i + 1]);
			let j = i + 1;
			if (n === 'update' || n === 'share') j = i + 2;
			else if (n === 'no' && word(t[i + 2]) === 'key' && word(t[i + 3]) === 'update')
				j = i + 4;
			else if (n === 'key' && word(t[i + 2]) === 'share') j = i + 3;
			if (j > i + 1) {
				ctx.note('pg-for-update');
				if (word(t[j]) === 'of') {
					j++;
					while (
						t[j] !== undefined &&
						(t[j]?.type === 'identifier' ||
							t[j]?.type === 'quoted_identifier' ||
							isSym(t[j], ',') ||
							isSym(t[j], '.'))
					) {
						if (word(t[j]) === 'nowait' || word(t[j]) === 'skip') break;
						j++;
					}
				}
				if (word(t[j]) === 'nowait') j++;
				else if (word(t[j]) === 'skip' && word(t[j + 1]) === 'locked') {
					throw new PgRefusal('pg-for-update', 'SKIP LOCKED', '0A000');
				}
				i = j - 1;
				continue;
			}
		}
		out.push(t[i] as Tk);
	}
	return out;
}

// #endregion

// #region result columns

interface Scope {
	tables: PgTableSchema[];
	/** alias or name to schema */
	byName: Map<string, PgTableSchema>;
}

const FROM_ENDERS = new Set([
	'where',
	'group',
	'order',
	'limit',
	'offset',
	'having',
	'union',
	'intersect',
	'except',
	'returning',
	'window',
	'for',
	'fetch',
	'on',
	'using',
	'join',
	'left',
	'right',
	'inner',
	'full',
	'cross',
	'natural',
	'lateral',
	'set'
]);

/** the catalog tables a statement's top-level FROM, JOIN, UPDATE or INTO names */
function scopeOf(t: Tk[], state: PgState): Scope {
	const tables: PgTableSchema[] = [];
	const byName = new Map<string, PgTableSchema>();
	let depth = 0;
	for (let i = 0; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) depth--;
		else if (depth === 0) {
			const w = word(tok);
			if (
				w === 'from' ||
				w === 'join' ||
				w === 'into' ||
				w === 'update' ||
				(isSym(tok, ',') && tables.length > 0)
			) {
				let j = i + 1;
				if (word(t[j]) === 'only') j++;
				const nameTok = t[j];
				if (
					nameTok === undefined ||
					(nameTok.type !== 'identifier' && nameTok.type !== 'quoted_identifier')
				)
					continue;
				const name = identText(nameTok);
				const schema = state.db.catalog.get(name);
				if (schema === undefined) continue;
				let alias = name;
				const a = t[j + 1];
				if (word(a) === 'as' && t[j + 2] !== undefined) alias = identText(t[j + 2] as Tk);
				else if (a?.type === 'identifier' && !FROM_ENDERS.has(a.text.toLowerCase()))
					alias = identText(a);
				tables.push(schema);
				byName.set(alias, schema);
				byName.set(name, schema);
			}
		}
	}
	return { tables, byName };
}

/** the items of the select list (or RETURNING list) that starts after token index `from` */
function listItems(t: Tk[], from: number): Tk[][] {
	const items: Tk[][] = [];
	let cur: Tk[] = [];
	let depth = 0;
	for (let i = from; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0) {
			const w = word(tok);
			if (
				isSym(tok, ';') ||
				(w !== undefined &&
					[
						'from',
						'union',
						'intersect',
						'except',
						'where',
						'order',
						'group',
						'limit',
						'offset',
						'having',
						'on',
						'into',
						'window'
					].includes(w))
			) {
				break;
			}
			if (isSym(tok, ',')) {
				items.push(cur);
				cur = [];
				continue;
			}
		}
		cur.push(tok);
	}
	if (cur.length > 0) items.push(cur);
	return items;
}

/** index just after the first SELECT (and DISTINCT or ALL) of a statement */
function selectListStart(t: Tk[]): number {
	let depth = 0;
	let first = -1;
	for (let i = 0; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) depth--;
		else if (word(tok) === 'select') {
			if (depth === 0) {
				first = i;
				break;
			}
			if (first < 0) first = i;
		}
	}
	if (first < 0) return -1;
	let i = first + 1;
	if (word(t[i]) === 'all') i++;
	else if (word(t[i]) === 'distinct') {
		if (word(t[i + 1]) === 'on') throw new PgRefusal('pg-distinct-on', 'DISTINCT ON', '0A000');
		i++;
	}
	return i;
}

const BOOLEAN_WORDS = new Set([
	'and',
	'or',
	'not',
	'like',
	'ilike',
	'in',
	'is',
	'between',
	'exists'
]);

function trimParens(item: Tk[]): Tk[] {
	let x = item;
	while (x.length >= 2 && isSym(x[0], '(') && isSym(x[x.length - 1], ')')) {
		let depth = 0;
		let wraps = true;
		for (let i = 0; i < x.length - 1; i++) {
			if (isSym(x[i], '(')) depth++;
			if (isSym(x[i], ')')) depth--;
			if (depth === 0) {
				wraps = false;
				break;
			}
		}
		if (!wraps) break;
		x = x.slice(1, -1);
	}
	return x;
}

/** the index of the last depth-0 `::` of an item, or -1 */
function lastCast(item: Tk[]): number {
	let depth = 0;
	let found = -1;
	item.forEach((tok, i) => {
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) depth--;
		else if (depth === 0 && tok.type === 'operator' && tok.text === '::') found = i;
	});
	return found;
}

const FUNCTION_TYPES: Record<string, number | 'arg'> = {
	count: 20,
	nextval: 20,
	currval: 20,
	lastval: 20,
	setval: 20,
	current_schema: 19,
	current_database: 19,
	current_user: 19,
	session_user: 19,
	version: 25,
	pg_get_serial_sequence: 25,
	lower: 25,
	upper: 25,
	substr: 25,
	substring: 25,
	concat: 25,
	replace: 25,
	trim: 25,
	length: 23,
	char_length: 23,
	random: 701,
	max: 'arg',
	min: 'arg',
	coalesce: 'arg',
	abs: 'arg',
	greatest: 'arg',
	least: 'arg'
};

function columnReply(col: PgColumn): ReplyColumn {
	const info = typeInfo(col.type);
	const out: ReplyColumn = { name: col.name, oid: info.oid };
	if (info.kind === 'vector') out.kind = 'vector';
	else if (info.kind === 'bool') out.kind = 'bool';
	else if (info.kind === 'bytea') out.kind = 'bytea';
	return out;
}

function findColumn(item: Tk[], scope: Scope): PgColumn | undefined {
	if (item.length === 1 && ['identifier', 'quoted_identifier'].includes((item[0] as Tk).type)) {
		const name = identText(item[0] as Tk);
		for (const t of scope.tables) {
			const c = t.columns.find((x) => x.name === name);
			if (c !== undefined) return c;
		}
	}
	if (item.length === 3 && isSym(item[1], '.')) {
		const t = scope.byName.get(identText(item[0] as Tk));
		return t?.columns.find((x) => x.name === identText(item[2] as Tk));
	}
	return undefined;
}

/** the name and, where it can be read from the text, the type of one select item */
function describeItem(item: Tk[], scope: Scope, explicitName?: string): ReplyColumn {
	const body = trimParens(item);
	const castAt = lastCast(body);
	let name = explicitName;
	let oid: number | undefined;
	let kind: ReplyColumn['kind'];
	if (castAt > 0) {
		try {
			const typeTokens = body.slice(castAt + 1);
			if (word(typeTokens[0]) === 'regclass') oid = 2205;
			else {
				const parsed = parseType(new Cursor(typeTokens));
				const info = typeInfo(parsed.key);
				oid = info.oid;
				if (info.kind === 'vector') kind = 'vector';
				else if (info.kind === 'bool') kind = 'bool';
				name ??= findColumn(body.slice(0, castAt), scope)?.name ?? info.udt;
			}
		} catch {
			/* an unreadable type is typed from the value */
		}
		if (name === undefined) name = describeItem(body.slice(0, castAt), scope).name;
		return kind === undefined
			? withOid(name, oid)
			: { name, ...(oid === undefined ? {} : { oid }), kind };
	}
	const col = findColumn(body, scope);
	if (col !== undefined) {
		const r = columnReply(col);
		return explicitName === undefined ? r : { ...r, name: explicitName };
	}
	if (body.length === 1) {
		const only = body[0] as Tk;
		if (only.type === 'number')
			oid = /^\d+$/.test(only.text) ? (Number(only.text) > 2147483647 ? 20 : 23) : 1700;
		else if (only.type === 'string') oid = 25;
		else if (word(only) === 'true' || word(only) === 'false') oid = 16;
		return withOid(
			name ??
				(only.type === 'identifier' && oid === undefined
					? only.text.toLowerCase()
					: '?column?'),
			oid
		);
	}
	// a call that spans the whole item
	const fn = word(body[0]);
	if (fn !== undefined && isSym(body[1], '(')) {
		let depth = 0;
		let closeAt = -1;
		for (let i = 1; i < body.length; i++) {
			if (isSym(body[i], '(')) depth++;
			if (isSym(body[i], ')') && --depth === 0) {
				closeAt = i;
				break;
			}
		}
		if (closeAt === body.length - 1) {
			const known = FUNCTION_TYPES[fn];
			if (known === 'arg') {
				const args = callArgs(body, 1).args;
				const inner = describeItem(args[0] ?? [], scope);
				return {
					name: name ?? fn,
					...(inner.oid === undefined ? {} : { oid: inner.oid }),
					...(inner.kind === undefined ? {} : { kind: inner.kind })
				};
			}
			return withOid(name ?? fn, known);
		}
	}
	// the distance operators answer float8
	if (body.some((x) => x.type === 'operator' && ['<->', '<=>', '<#>'].includes(x.text))) {
		return withOid(name ?? '?column?', 701);
	}
	let depth = 0;
	let boolean = false;
	let concat = false;
	for (const x of body) {
		if (isSym(x, '(')) depth++;
		else if (isSym(x, ')')) depth--;
		else if (depth === 0) {
			if (x.type === 'operator' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(x.text))
				boolean = true;
			if (x.type === 'identifier' && BOOLEAN_WORDS.has(x.text.toLowerCase())) boolean = true;
			if (x.type === 'operator' && x.text === '||') concat = true;
		}
	}
	if (boolean) return { name: name ?? '?column?', oid: 16, kind: 'bool' };
	if (concat) return withOid(name ?? '?column?', 25);
	if (word(body[0]) === 'case') return withOid(name ?? 'case', undefined);
	if (word(body[0]) === 'exists') return { name: name ?? 'exists', oid: 16, kind: 'bool' };
	return withOid(name ?? '?column?', undefined);
}

const withOid = (name: string, oid: number | undefined): ReplyColumn =>
	oid === undefined ? { name } : oid === 16 ? { name, oid, kind: 'bool' } : { name, oid };

/** the name an alias token carries and the item it follows */
function splitAlias(item: Tk[]): { body: Tk[]; alias?: string } {
	const n = item.length;
	if (n >= 3 && word(item[n - 2]) === 'as') {
		return { body: item.slice(0, n - 2), alias: identText(item[n - 1] as Tk) };
	}
	// a bare alias: an identifier after something that ends an operand
	if (n >= 2) {
		const last = item[n - 1] as Tk;
		const prev = item[n - 2] as Tk;
		const lastIsName = last.type === 'identifier' || last.type === 'quoted_identifier';
		const prevEnds =
			['string', 'number', 'parameter', 'quoted_identifier'].includes(prev.type) ||
			isSym(prev, ')') ||
			(prev.type === 'identifier' && !isSym(item[n - 3], '.') && false);
		if (lastIsName && prevEnds && !BOOLEAN_WORDS.has((last.text || '').toLowerCase())) {
			return { body: item.slice(0, n - 1), alias: identText(last) };
		}
		if (
			lastIsName &&
			prev.type === 'identifier' &&
			![
				'and',
				'or',
				'not',
				'is',
				'in',
				'like',
				'ilike',
				'between',
				'then',
				'else',
				'when',
				'by',
				'from',
				'case',
				'distinct'
			].includes(prev.text.toLowerCase()) &&
			!isSym(item[n - 3], '.') &&
			n === 2
		) {
			return { body: item.slice(0, n - 1), alias: identText(last) };
		}
	}
	return { body: item };
}

/** describes the items of a select or RETURNING list; undefined when one is a star */
function describeList(items: Tk[][], scope: Scope): ReplyColumn[] | undefined {
	const out: ReplyColumn[] = [];
	for (const item of items) {
		const last = item[item.length - 1];
		if (
			item.length >= 1 &&
			last?.text === '*' &&
			(item.length === 1 || isSym(item[item.length - 2], '.'))
		) {
			return undefined;
		}
		const { body, alias } = splitAlias(item);
		out.push(describeItem(body, scope, alias));
	}
	return out;
}

// #endregion

// #region the context

function makeContext(state: PgState, note: (id: string) => void): PgContext {
	const ctx: PgContext = {
		state,
		note,
		params: { max: 0, transforms: [] },
		rewrite: (tokens) =>
			rewriteExpressions(rewriteCasts(dropQualifiers(tokens, state.schema), ctx), ctx),
		text: (tokens) => emitText(tokens, ctx)
	};
	return ctx;
}

/** the SQLite text of a whole statement: expression passes, then ordering and limit forms */
function finish(tokens: Tk[], ctx: PgContext): string {
	let t = ctx.rewrite(tokens);
	t = dropLockClause(t, ctx);
	t = orderByNulls(t, ctx);
	t = limitForms(t, ctx);
	const sql = emitText(t, ctx);
	if (ctx.params.max > 0) ctx.note('pg-placeholder-dollar');
	return sql;
}

const sourceText = (tokens: readonly Tk[]): string =>
	tokens.map((t, i) => (i > 0 && t.ws ? ' ' : '') + t.text).join('');

// #endregion

// #region statements

function step(sql: string, ctx: PgContext): PgStep {
	return { sql, uses: ctx.params.max };
}

/** the INSERT, UPDATE or DELETE plan */
function planWrite(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const verb = word(t[0]) as 'insert' | 'update' | 'delete';
	const tag = verb.toUpperCase() as 'INSERT' | 'UPDATE' | 'DELETE';
	ctx.note(verb === 'insert' ? 'pg-insert-plain' : 'pg-update-delete-plain');
	let i = 1;
	if (verb === 'insert') {
		if (word(t[i]) !== 'into')
			throw new PgRefusal('pg-unknown-statement', 'INSERT needs INTO', '42601');
		i++;
	} else if (verb === 'delete') {
		if (word(t[i]) !== 'from')
			throw new PgRefusal('pg-unknown-statement', 'DELETE needs FROM', '42601');
		i++;
	}
	if (word(t[i]) === 'only') i++;
	const tableTokens: Tk[] = [];
	// the table name, possibly schema-qualified
	let j = i;
	while (
		t[j] !== undefined &&
		(t[j]?.type === 'identifier' || t[j]?.type === 'quoted_identifier' || isSym(t[j], '.'))
	) {
		if (
			isSym(t[j], '.') === false &&
			tableTokens.length > 0 &&
			!isSym(tableTokens[tableTokens.length - 1], '.')
		)
			break;
		tableTokens.push(t[j] as Tk);
		j++;
	}
	const tableName =
		tableTokens.length === 0 ? undefined : identText(tableTokens[tableTokens.length - 1] as Tk);
	const schema = tableName === undefined ? undefined : state.db.catalog.get(tableName);
	let tokens = t;
	let serialOmitted = false;
	if (word(t[0]) === 'delete' && t.some((x, k) => word(x) === 'using' && k > i)) {
		throw new PgRefusal('pg-delete-using', 'DELETE ... USING', '0A000');
	}
	if (word(t[0]) === 'insert' && word(t[j]) === 'on' && false) tokens = t;
	if (verb === 'insert' && schema !== undefined) {
		const r = coerceInsert(t, j, schema, ctx);
		tokens = r.tokens;
		serialOmitted = r.serialOmitted;
	} else if (verb === 'update' && schema !== undefined) {
		tokens = coerceUpdate(t, schema, ctx);
	}
	if (tokens.some((x, k) => word(x) === 'on' && word(tokens[k + 1]) === 'conflict')) {
		const k = tokens.findIndex(
			(x, n) => word(x) === 'on' && word(tokens[n + 1]) === 'conflict'
		);
		if (word(tokens[k + 2]) === 'on' && word(tokens[k + 3]) === 'constraint') {
			throw new PgRefusal('pg-on-conflict-constraint', 'ON CONFLICT ON CONSTRAINT', '0A000');
		}
		const doAt = tokens.findIndex((x, n) => n > k && word(x) === 'do');
		ctx.note(
			word(tokens[doAt + 1]) === 'nothing'
				? 'pg-on-conflict-do-nothing'
				: 'pg-on-conflict-do-update'
		);
		const expanded = expandRowSet(tokens, ctx);
		if (expanded !== undefined) tokens = expanded;
	}
	let returningAt = -1;
	let depth = 0;
	tokens.forEach((x, k) => {
		if (isSym(x, '(')) depth++;
		else if (isSym(x, ')')) depth--;
		else if (depth === 0 && word(x) === 'returning') returningAt = k;
	});
	const scope = scopeOf(tokens, state);
	let returning: ReplyColumn[] | undefined;
	if (returningAt >= 0) {
		ctx.note('pg-returning');
		const described = describeList(listItems(tokens, returningAt + 1), scope);
		// a star in RETURNING reads its names from the cursor, typed by the table
		returning = described ?? [];
		if (described === undefined) returning = (schema?.columns ?? []).map(columnReply);
	}
	const sql = finish(tokens, ctx);
	const plan: PgPlan = {
		kind: 'write',
		steps: [step(sql, ctx)],
		tag,
		params: ctx.params.max,
		transforms: ctx.params.transforms
	};
	if (returning !== undefined) plan.returning = returning;
	const serialCol = schema?.columns.find((c) => c.serial === true);
	if (verb === 'insert' && schema !== undefined && serialCol !== undefined && serialOmitted) {
		plan.serial = { sequence: sequenceName(schema.name, serialCol.name) };
	}
	return plan;
}

/** `DO UPDATE SET (a, b) = (EXCLUDED.a, EXCLUDED.b)` as one assignment per column; undefined when the SET is not a row */
function expandRowSet(tokens: Tk[], ctx: PgContext): Tk[] | undefined {
	const doAt = tokens.findIndex((x, n) => word(x) === 'do' && word(tokens[n + 1]) === 'update');
	if (doAt < 0 || word(tokens[doAt + 2]) !== 'set' || !isSym(tokens[doAt + 3], '('))
		return undefined;
	ctx.note('pg-on-conflict-row-set');
	const names = callArgs(tokens, doAt + 3);
	if (!isSym(tokens[names.end], '=') || !isSym(tokens[names.end + 1], '(')) {
		throw new PgRefusal('pg-unknown-statement', 'SET (columns) needs = (values)', '42601');
	}
	const values = callArgs(tokens, names.end + 1);
	if (values.args.length !== names.args.length) {
		throw new PgRefusal('pg-unknown-statement', 'SET column and value counts differ', '42601');
	}
	const pairs: Tk[] = [];
	names.args.forEach((col, i) => {
		if (i > 0) pairs.push(mk(',', 'punct', false));
		const name = ctx.text(ctx.rewrite(col));
		const value = ctx.text(ctx.rewrite(values.args[i] as Tk[]));
		pairs.push(mk(`${name} = ${value}`, 'identifier'));
	});
	return [
		...tokens.slice(0, doAt + 2),
		mk('SET', 'identifier', tokens[doAt + 2]?.ws ?? true),
		...pairs,
		...tokens.slice(values.end)
	];
}

/** `x::vector(n)` appended to a value bound for a vector column; DEFAULT becomes its value */
function coerceItem(item: Tk[], col: PgColumn | undefined): Tk[] {
	if (col === undefined) return item;
	if (item.length === 1 && word(item[0]) === 'default') {
		return [
			mk(
				col.serial === true ? 'NULL' : (col.defaultSql ?? 'NULL'),
				'identifier',
				item[0]?.ws ?? true
			)
		];
	}
	if (typeInfo(col.type).kind !== 'vector') return item;
	let body = item;
	const castAt = lastCast(item);
	if (castAt > 0 && word(item[castAt + 1]) === 'vector') body = item.slice(0, castAt);
	if (body.length === 1 && word(body[0]) === 'null') return body;
	const dims =
		col.dims === undefined
			? []
			: [
					mk('(', 'punct', false),
					mk(String(col.dims), 'number', false),
					mk(')', 'punct', false)
				];
	return [...body, mk('::', 'operator', false), mk('vector', 'identifier', false), ...dims];
}

function rebuildTuple(open: Tk[], items: Tk[][]): Tk[] {
	const out: Tk[] = [{ ...mk('(', 'punct', open[0]?.ws ?? true) }];
	items.forEach((item, i) => {
		if (i > 0) out.push(mk(',', 'punct', false));
		out.push(
			...item.map((x, k) =>
				k === 0 && i > 0 ? { ...x, ws: true } : k === 0 ? { ...x, ws: false } : x
			)
		);
	});
	out.push(mk(')', 'punct', false));
	return out;
}

/** coerces vector values and DEFAULT items of an INSERT ... VALUES, and finds an omitted serial */
function coerceInsert(
	t: Tk[],
	afterTable: number,
	schema: PgTableSchema,
	ctx: PgContext
): { tokens: Tk[]; serialOmitted: boolean } {
	let i = afterTable;
	let columns: PgColumn[] = schema.columns;
	let listed = false;
	if (isSym(t[i], '(') && word(t[i + 1]) !== 'select') {
		const call = callArgs(t, i);
		columns = call.args.map((a) => {
			const name = identText(a[0] as Tk);
			const c = schema.columns.find((x) => x.name === name);
			if (c === undefined) {
				throw new PgRefusal(
					'pg-unknown-statement',
					`column "${name}" of relation "${schema.name}" does not exist`,
					'42703'
				);
			}
			return c;
		});
		listed = true;
		i = call.end;
	}
	const serialCol = schema.columns.find((c) => c.serial === true);
	let serialOmitted = serialCol !== undefined && listed && !columns.includes(serialCol);
	if (word(t[i]) === 'default' && word(t[i + 1]) === 'values') {
		return { tokens: t, serialOmitted: serialCol !== undefined };
	}
	if (word(t[i]) !== 'values') return { tokens: t, serialOmitted };
	const out: Tk[] = t.slice(0, i + 1);
	let k = i + 1;
	let first = true;
	while (isSym(t[k], '(')) {
		const call = callArgs(t, k);
		const items = call.args.map((a, n) => {
			const col = columns[n];
			if (
				first &&
				serialCol !== undefined &&
				col === serialCol &&
				a.length === 1 &&
				word(a[0]) === 'default'
			) {
				serialOmitted = true;
			}
			return coerceItem(a, col);
		});
		out.push(...rebuildTuple([t[k] as Tk], items));
		first = false;
		k = call.end;
		if (isSym(t[k], ',')) {
			out.push(t[k] as Tk);
			k++;
		} else break;
	}
	out.push(...t.slice(k));
	void ctx;
	return { tokens: out, serialOmitted };
}

/** coerces vector values of `SET col = value` */
function coerceUpdate(t: Tk[], schema: PgTableSchema, ctx: PgContext): Tk[] {
	const setAt = t.findIndex((x) => word(x) === 'set');
	if (setAt < 0) return t;
	let end = t.length;
	let depth = 0;
	for (let i = setAt + 1; i < t.length; i++) {
		if (isSym(t[i], '(')) depth++;
		else if (isSym(t[i], ')')) depth--;
		else if (depth === 0 && ['from', 'where', 'returning'].includes(word(t[i]) ?? '')) {
			end = i;
			break;
		}
	}
	const parts = splitItems(t.slice(setAt + 1, end));
	const rebuilt: Tk[] = [];
	parts.forEach((part, n) => {
		const eq = part.findIndex((x) => x.type === 'operator' && x.text === '=');
		if (eq > 0 && part[eq - 1] !== undefined) {
			const col = schema.columns.find((c) => c.name === identText(part[eq - 1] as Tk));
			const value = coerceItem(part.slice(eq + 1), col);
			part = [
				...part.slice(0, eq + 1),
				...value.map((x, k) => (k === 0 ? { ...x, ws: true } : x))
			];
		}
		if (n > 0) rebuilt.push(mk(',', 'punct', false));
		rebuilt.push(...part);
	});
	void ctx;
	return [...t.slice(0, setAt + 1), ...rebuilt, ...t.slice(end)];
}

/** a SELECT, VALUES or WITH ... SELECT */
function planRead(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	ctx.note('pg-select-plain');
	if (t.some((x) => x.type === 'operator' && ['<->', '<=>', '<#>'].includes(x.text))) {
		return planVector(t, ctx, {
			scopeOf: (x) => scopeOf(x, state),
			finish: (x) => finish(x, ctx),
			describe: (x) => {
				const start = selectListStart(x);
				return start < 0 ? undefined : describeList(listItems(x, start), scopeOf(x, state));
			}
		});
	}
	if (
		t.some(
			(x, i) =>
				word(x) === 'into' &&
				word(t[i - 1]) !== 'insert' &&
				i > 0 &&
				word(t[0]) === 'select'
		)
	) {
		throw new PgRefusal('pg-select-into', 'SELECT INTO', '0A000');
	}
	const start = selectListStart(t);
	const scope = scopeOf(t, state);
	const columns = start < 0 ? undefined : describeList(listItems(t, start), scope);
	const sql = finish(t, ctx);
	const plan: PgPlan = {
		kind: 'read',
		step: step(sql, ctx),
		params: ctx.params.max,
		transforms: ctx.params.transforms
	};
	if (columns !== undefined) plan.columns = columns;
	else if (scope.tables.length > 0) plan.columns = undefined;
	if (columns === undefined && scope.tables.length > 0) {
		(plan as { tables?: string[] }).tables = scope.tables.map((x) => x.name);
	}
	return plan;
}

// #endregion

// #region DDL

function hooksFor(ctx: PgContext): DdlHooks {
	return {
		expr: (tokens) => ctx.text(ctx.rewrite(tokens as Tk[])),
		source: (tokens) => sourceText(tokens as Tk[])
	};
}

const metaUpsert = (schema: PgTableSchema): PgStep => ({
	sql: `INSERT OR REPLACE INTO ${META_TABLE} (name, def) VALUES (${encodeSqliteString(schema.name)}, ${encodeSqliteString(schemaToJson(schema))})`,
	uses: 0
});

const metaDelete = (name: string): PgStep => ({
	sql: `DELETE FROM ${META_TABLE} WHERE name = ${encodeSqliteString(name)}`,
	uses: 0
});

const metaEnsure: PgStep = { sql: META_DDL, uses: 0 };

function exists(name: string, state: PgState): PgTableSchema | undefined {
	return state.db.catalog.get(name);
}

function needTable(name: string, state: PgState): PgTableSchema {
	const s = exists(name, state);
	if (s === undefined) {
		throw new PgRefusal('pg-unknown-statement', `relation "${name}" does not exist`, '42P01');
	}
	return s;
}

const errorPlan = (sqlstate: string, message: string, refused?: string): PgPlan =>
	refused === undefined
		? { kind: 'error', sqlstate, message }
		: { kind: 'error', sqlstate, message, refused };

function planCreateTable(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	const w = cur.word();
	if (w === 'temp' || w === 'temporary' || w === 'unlogged' || w === 'global' || w === 'local') {
		throw new PgRefusal('pg-temp-table', `CREATE ${w.toUpperCase()} TABLE`, '0A000');
	}
	if (!cur.eat('table')) throw new PgRefusal('pg-unknown-statement', 'expected TABLE', '42601');
	const ifNotExists = cur.eatAll('if', 'not', 'exists');
	const name = cur.qualifiedName(state.schema);
	if (cur.word() === 'as') throw new PgRefusal('pg-create-table-as', 'CREATE TABLE AS', '0A000');
	if (!isSym(cur.peek(), '(')) throw new PgRefusal('pg-unknown-statement', 'expected (', '42601');
	const body = cur.group();
	if (!cur.done) {
		throw new PgRefusal(
			'pg-create-table-option',
			`after the column list: ${cur.peek()?.text}`,
			'0A000'
		);
	}
	if (name.startsWith('sqlite_') || name === META_TABLE) {
		throw new PgRefusal('pg-unknown-statement', `"${name}" is reserved`, '42939');
	}
	if (exists(name, state) !== undefined) {
		if (ifNotExists) return { kind: 'ddl', steps: [], effect: {}, tag: 'CREATE TABLE' };
		return errorPlan('42P07', `relation "${name}" already exists`);
	}
	const schema = parseTableBody(name, body, hooksFor(ctx));
	ctx.note('pg-create-table');
	for (const c of schema.columns) {
		const info = typeInfo(c.type);
		if (c.serial === true) ctx.note('pg-serial');
		if (info.kind === 'vector') ctx.note('pg-vector-type');
		if (info.kind === 'bool') ctx.note('pg-boolean');
	}
	if (ifNotExists) ctx.note('pg-create-table-if-not-exists');
	return {
		kind: 'ddl',
		steps: [metaEnsure, { sql: createTableSql(schema), uses: 0 }, metaUpsert(schema)],
		effect: { catalogSet: schema },
		tag: 'CREATE TABLE'
	};
}

function planCreateIndex(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	const unique = cur.eat('unique') !== undefined;
	if (!cur.eat('index')) throw new PgRefusal('pg-unknown-statement', 'expected INDEX', '42601');
	if (cur.eat('concurrently'))
		throw new PgRefusal('pg-index-concurrently', 'CONCURRENTLY', '0A000');
	const ifNotExists = cur.eatAll('if', 'not', 'exists');
	let name: string | undefined;
	if (cur.word() !== 'on') name = cur.qualifiedName(state.schema);
	if (!cur.eat('on')) throw new PgRefusal('pg-unknown-statement', 'expected ON', '42601');
	cur.eat('only');
	const table = cur.qualifiedName(state.schema);
	const schema = needTable(table, state);
	let method = 'btree';
	if (cur.eat('using')) method = cur.name();
	if (!['btree', 'hnsw', 'ivfflat'].includes(method)) {
		throw new PgRefusal('pg-index-method', `USING ${method}`, '0A000');
	}
	if (!isSym(cur.peek(), '(')) throw new PgRefusal('pg-unknown-statement', 'expected (', '42601');
	const itemsTokens = cur.group();
	const items = splitItems(itemsTokens);
	const sqliteKeys: string[] = [];
	const shown: string[] = [];
	for (const item of items) {
		let end = item.length;
		let order = '';
		for (let k = 0; k < item.length; k++) {
			const w = word(item[k]);
			if (w === 'nulls')
				throw new PgRefusal('pg-index-nulls', 'NULLS FIRST or LAST in an index', '0A000');
			if ((w === 'asc' || w === 'desc') && k === item.length - 1) {
				order = ` ${w.toUpperCase()}`;
				end = k;
			}
		}
		let keyTokens = item.slice(0, end);
		// an operator class, such as vector_l2_ops, follows the key
		if (
			method !== 'btree' &&
			keyTokens.length > 1 &&
			/_ops$/.test((keyTokens[keyTokens.length - 1] as Tk).text)
		) {
			keyTokens = keyTokens.slice(0, -1);
		}
		sqliteKeys.push(ctx.text(ctx.rewrite(keyTokens)) + order);
		shown.push(sourceText(keyTokens).replaceAll('"', '').toLowerCase() + order);
	}
	let where: string | undefined;
	let whereSql = '';
	if (cur.eat('where')) {
		const rest = t.slice(cur.i);
		where = sourceText(rest);
		whereSql = ` WHERE ${ctx.text(ctx.rewrite(rest))}`;
		cur.i = t.length;
	}
	if (!cur.done)
		throw new PgRefusal('pg-index-method', `unsupported clause ${cur.peek()?.text}`, '0A000');
	const known = new Set<string>();
	for (const s of state.db.catalog.values()) {
		for (const ix of s.indexes) known.add(ix.name);
		for (const u of s.uniques) known.add(u.name);
		known.add(s.primaryKeyName ?? `${s.name}_pkey`);
	}
	const indexName = name ?? `${table}_${shown.join('_').replace(/[^a-z0-9_]/g, '')}_idx`;
	if (known.has(indexName)) {
		if (ifNotExists) return { kind: 'ddl', steps: [], effect: {}, tag: 'CREATE INDEX' };
		return errorPlan('42P07', `relation "${indexName}" already exists`);
	}
	const ix: PgIndex = { name: indexName, unique, method, columns: shown };
	if (where !== undefined) ix.where = where;
	const next: PgTableSchema = { ...schema, indexes: [...schema.indexes, ix] };
	ctx.note('pg-create-index');
	const steps: PgStep[] = [];
	if (method === 'btree') {
		steps.push({
			sql: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${quoteName(indexName)} ON ${quoteName(table)} (${sqliteKeys.join(', ')})${whereSql}`,
			uses: 0
		});
	} else ctx.note('pg-vector-index');
	steps.push(metaUpsert(next));
	return { kind: 'ddl', steps, effect: { catalogSet: next }, tag: 'CREATE INDEX' };
}

function planDrop(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	const what = cur.eat('table', 'index');
	if (what === undefined)
		throw new PgRefusal('pg-unknown-statement', 'expected TABLE or INDEX', '42601');
	cur.eat('concurrently');
	const ifExists = cur.eatAll('if', 'exists');
	const names: string[] = [cur.qualifiedName(state.schema)];
	while (cur.eatSym(',')) names.push(cur.qualifiedName(state.schema));
	let cascade = false;
	if (cur.eat('cascade')) cascade = true;
	else cur.eat('restrict');
	if (!cur.done)
		throw new PgRefusal('pg-unknown-statement', `unexpected "${cur.peek()?.text}"`, '42601');
	const steps: PgStep[] = [];
	const dropped: string[] = [];
	const touched = new Map<string, PgTableSchema>();
	for (const name of names) {
		if (what === 'table') {
			if (exists(name, state) === undefined) {
				if (ifExists) continue;
				return errorPlan('42P01', `table "${name}" does not exist`);
			}
			steps.push({ sql: `DROP TABLE ${quoteName(name)}`, uses: 0 }, metaDelete(name));
			dropped.push(name);
			ctx.note('pg-drop-table');
			if (cascade) ctx.note('pg-drop-cascade');
		} else {
			let owner: PgTableSchema | undefined;
			for (const s of state.db.catalog.values()) {
				if ((touched.get(s.name) ?? s).indexes.some((ix) => ix.name === name))
					owner = touched.get(s.name) ?? s;
			}
			if (owner === undefined) {
				if (ifExists) continue;
				return errorPlan('42704', `index "${name}" does not exist`);
			}
			const ix = owner.indexes.find((x) => x.name === name) as PgIndex;
			const next = { ...owner, indexes: owner.indexes.filter((x) => x.name !== name) };
			touched.set(next.name, next);
			if (ix.method === 'btree')
				steps.push({ sql: `DROP INDEX ${quoteName(name)}`, uses: 0 });
			steps.push(metaUpsert(next));
			ctx.note('pg-drop-index');
		}
	}
	const effect: PgPlan & { kind: 'ddl' } = {
		kind: 'ddl',
		steps,
		effect: { catalogDrop: dropped },
		tag: what === 'table' ? 'DROP TABLE' : 'DROP INDEX'
	};
	if (touched.size > 0) {
		// one set per statement; a second touched table is applied by the executor through its schema row
		effect.effect.catalogSet = [...touched.values()][0] as PgTableSchema;
	}
	return effect;
}

function planTruncate(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	cur.eat('table');
	cur.eat('only');
	const names: string[] = [cur.qualifiedName(state.schema)];
	while (cur.eatSym(',')) names.push(cur.qualifiedName(state.schema));
	let restart = false;
	if (cur.eatAll('restart', 'identity')) restart = true;
	else cur.eatAll('continue', 'identity');
	if (!cur.eat('cascade')) cur.eat('restrict');
	if (!cur.done)
		throw new PgRefusal('pg-unknown-statement', `unexpected "${cur.peek()?.text}"`, '42601');
	const steps: PgStep[] = [];
	for (const name of names) {
		needTable(name, state);
		steps.push({ sql: `DELETE FROM ${quoteName(name)}`, uses: 0 });
		if (restart) {
			steps.push({
				sql: `DELETE FROM sqlite_sequence WHERE name = ${encodeSqliteString(name)}`,
				uses: 0
			});
			ctx.note('pg-truncate-restart-identity');
		}
	}
	ctx.note('pg-truncate');
	return { kind: 'ddl', steps, effect: {}, tag: 'TRUNCATE TABLE' };
}

function planComment(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	if (!cur.eat('on')) throw new PgRefusal('pg-unknown-statement', 'expected ON', '42601');
	const what = cur.eat('table', 'column');
	if (what === undefined) throw new PgRefusal('pg-comment-on', 'COMMENT ON that object', '0A000');
	let table = cur.qualifiedName(state.schema);
	let column: string | undefined;
	if (what === 'column') {
		// table.column, or schema.table.column
		const parts = [table];
		while (cur.eatSym('.')) parts.push(cur.name());
		if (parts.length < 2)
			throw new PgRefusal('pg-unknown-statement', 'a column needs its table', '42601');
		column = parts[parts.length - 1] as string;
		table = parts[parts.length - 2] as string;
	}
	if (!cur.eat('is')) throw new PgRefusal('pg-unknown-statement', 'expected IS', '42601');
	const valueTok = cur.peek();
	let comment: string | undefined;
	if (word(valueTok) === 'null') comment = undefined;
	else if (valueTok?.type === 'string') comment = pgValue(valueTok.text);
	else throw new PgRefusal('pg-unknown-statement', 'expected a string or NULL', '42601');
	const schema = needTable(table, state);
	let next: PgTableSchema;
	if (column === undefined) {
		next = { ...schema };
		if (comment === undefined) delete next.comment;
		else next.comment = comment;
	} else {
		if (!schema.columns.some((c) => c.name === column)) {
			return errorPlan('42703', `column "${column}" of relation "${table}" does not exist`);
		}
		next = {
			...schema,
			columns: schema.columns.map((c) => {
				if (c.name !== column) return c;
				const copy = { ...c };
				if (comment === undefined) delete copy.comment;
				else copy.comment = comment;
				return copy;
			})
		};
	}
	ctx.note('pg-comment-on');
	return { kind: 'ddl', steps: [metaUpsert(next)], effect: { catalogSet: next }, tag: 'COMMENT' };
}

function pgValue(text: string): string {
	return text.startsWith("'") ? text.slice(1, -1).replaceAll("''", "'") : text;
}

function planAlter(t: Tk[], ctx: PgContext): PgPlan {
	const state = ctx.state;
	const cur = new Cursor(t);
	cur.i = 1;
	if (cur.word() === 'index') throw new PgRefusal('pg-alter-index', 'ALTER INDEX', '0A000');
	if (!cur.eat('table')) throw new PgRefusal('pg-unknown-statement', 'expected TABLE', '42601');
	const ifExists = cur.eatAll('if', 'exists');
	cur.eat('only');
	const name = cur.qualifiedName(state.schema);
	const schema0 = exists(name, state);
	if (schema0 === undefined) {
		if (ifExists) return { kind: 'ddl', steps: [], effect: {}, tag: 'ALTER TABLE' };
		return errorPlan('42P01', `relation "${name}" does not exist`);
	}
	let schema = schema0;
	const steps: PgStep[] = [];
	const rest = t.slice(cur.i);
	for (const part of splitItems(rest)) {
		const c = new Cursor(part);
		const verb = c.word();
		if (verb === 'add') {
			c.i++;
			const kind = c.word();
			if (
				kind === 'constraint' ||
				kind === 'primary' ||
				kind === 'unique' ||
				kind === 'check' ||
				kind === 'foreign'
			) {
				throw new PgRefusal('pg-alter-constraint', `ADD ${kind.toUpperCase()}`, '0A000');
			}
			c.eat('column');
			const ifNot = c.eatAll('if', 'not', 'exists');
			const probe = parseTableBody(name, c.t.slice(c.i), hooksFor(ctx));
			const col = probe.columns[0] as PgColumn;
			if (schema.columns.some((x) => x.name === col.name)) {
				if (ifNot) {
					ctx.note('pg-alter-add-column');
					continue;
				}
				return errorPlan(
					'42701',
					`column "${col.name}" of relation "${name}" already exists`
				);
			}
			if (probe.primaryKey.length > 0 || probe.uniques.length > 0 || col.serial === true) {
				throw new PgRefusal(
					'pg-alter-add-column',
					'a key or serial column added to a table',
					'0A000'
				);
			}
			if (col.notNull && col.defaultSql === undefined) {
				throw new PgRefusal('pg-alter-add-column', 'NOT NULL without a default', '0A000');
			}
			schema = {
				...schema,
				columns: [...schema.columns, col],
				checks: [...schema.checks, ...probe.checks]
			};
			steps.push({
				sql: `ALTER TABLE ${quoteName(name)} ADD COLUMN ${columnSql(col)}`,
				uses: 0
			});
			ctx.note('pg-alter-add-column');
			if (ifNot) ctx.note('pg-alter-add-column-if-not-exists');
		} else if (verb === 'drop') {
			c.i++;
			const kind = c.word();
			if (kind === 'constraint')
				throw new PgRefusal('pg-alter-constraint', 'DROP CONSTRAINT', '0A000');
			c.eat('column');
			const ifCol = c.eatAll('if', 'exists');
			const col = c.name();
			if (!c.eat('cascade')) c.eat('restrict');
			if (!schema.columns.some((x) => x.name === col)) {
				if (ifCol) continue;
				return errorPlan('42703', `column "${col}" of relation "${name}" does not exist`);
			}
			const used =
				schema.primaryKey.includes(col) ||
				schema.uniques.some((u) => u.columns.includes(col)) ||
				schema.indexes.some((ix) => ix.columns.some((k) => k.includes(col)));
			if (used)
				throw new PgRefusal(
					'pg-alter-drop-column',
					`column "${col}" is part of a key or an index`,
					'0A000'
				);
			schema = { ...schema, columns: schema.columns.filter((x) => x.name !== col) };
			steps.push({
				sql: `ALTER TABLE ${quoteName(name)} DROP COLUMN ${quoteName(col)}`,
				uses: 0
			});
			ctx.note('pg-alter-drop-column');
		} else if (verb === 'rename') {
			c.i++;
			if (c.eat('to')) {
				const to = c.name();
				if (exists(to, state) !== undefined)
					return errorPlan('42P07', `relation "${to}" already exists`);
				const renamed = { ...schema, name: to };
				steps.push(
					{ sql: `ALTER TABLE ${quoteName(name)} RENAME TO ${quoteName(to)}`, uses: 0 },
					metaDelete(name)
				);
				schema = renamed;
				ctx.note('pg-alter-rename');
				const plan: PgPlan = {
					kind: 'ddl',
					steps: [...steps, metaUpsert(renamed)],
					effect: { catalogDrop: [name], catalogSet: renamed },
					tag: 'ALTER TABLE'
				};
				return plan;
			}
			c.eat('column');
			const from = c.name();
			if (!c.eat('to')) throw new PgRefusal('pg-unknown-statement', 'expected TO', '42601');
			const to = c.name();
			if (!schema.columns.some((x) => x.name === from)) {
				return errorPlan('42703', `column "${from}" does not exist`);
			}
			const swap = (n: string) => (n === from ? to : n);
			schema = {
				...schema,
				columns: schema.columns.map((x) => (x.name === from ? { ...x, name: to } : x)),
				primaryKey: schema.primaryKey.map(swap),
				uniques: schema.uniques.map((u) => ({ ...u, columns: u.columns.map(swap) })),
				indexes: schema.indexes.map((ix) => ({ ...ix, columns: ix.columns.map(swap) }))
			};
			steps.push({
				sql: `ALTER TABLE ${quoteName(name)} RENAME COLUMN ${quoteName(from)} TO ${quoteName(to)}`,
				uses: 0
			});
			ctx.note('pg-alter-rename');
		} else if (verb === 'alter') {
			throw new PgRefusal('pg-alter-column', 'ALTER COLUMN', '0A000');
		} else {
			throw new PgRefusal(
				'pg-unknown-statement',
				`ALTER TABLE ${verb ?? ''}`.trim(),
				'0A000'
			);
		}
	}
	if (steps.length === 0) return { kind: 'ddl', steps: [], effect: {}, tag: 'ALTER TABLE' };
	steps.push(metaUpsert(schema));
	return { kind: 'ddl', steps, effect: { catalogSet: schema }, tag: 'ALTER TABLE' };
}

// #endregion

// #region session and transactions

/** `ALTER DATABASE name SET setting`: applied to this session, which is the only session this server keeps */
function planAlterDatabase(t: Tk[], ctx: PgContext): PgPlan {
	ctx.note('pg-alter-database');
	if (word(t[3]) !== 'set' || t[2] === undefined) {
		throw new PgRefusal(
			'pg-alter-database',
			'only ALTER DATABASE ... SET is supported',
			'0A000'
		);
	}
	const name = identText(t[2]);
	if (name !== ctx.state.database) {
		return errorPlan('3D000', `database "${name}" does not exist`, 'pg-alter-database');
	}
	const plan = planSet([mk('set', 'identifier'), ...t.slice(4)], ctx);
	return plan.kind === 'local' ? { ...plan, tag: 'ALTER DATABASE' } : plan;
}

const READ_ONLY_SETTINGS = new Set([
	'server_encoding',
	'max_identifier_length',
	'integer_datetimes',
	'is_superuser',
	'server_version'
]);

const KNOWN_SETTINGS = new Set([
	'client_encoding',
	'standard_conforming_strings',
	'search_path',
	'timezone',
	'datestyle',
	'transaction_isolation',
	'default_transaction_isolation',
	'application_name',
	'extra_float_digits',
	'bytea_output',
	'default_transaction_read_only',
	'statement_timeout',
	'lock_timeout',
	'idle_session_timeout',
	'client_min_messages',
	'intervalstyle',
	'lc_messages',
	'idle_in_transaction_session_timeout',
	'synchronous_commit',
	'row_security',
	'transaction_read_only',
	'role',
	'session_authorization'
]);

/** the formats the bridge writes bytea in; a `bytea_output` value outside these is refused */
const BYTEA_OUTPUT = new Set(['hex', 'escape']);

function settingValue(tokens: Tk[]): string {
	return tokens
		.filter((x) => !isSym(x, ','))
		.map((x) =>
			x.type === 'string'
				? pgValue(x.text)
				: x.type === 'quoted_identifier'
					? identText(x)
					: x.text
		)
		.join(', ');
}

function planSet(t: Tk[], ctx: PgContext): PgPlan {
	const cur = new Cursor(t);
	cur.i = 1;
	ctx.note('pg-set-option');
	if (cur.eat('session') && cur.eatAll('characteristics', 'as', 'transaction')) {
		if (cur.word() === 'isolation' && cur.word(2) === 'serializable') {
			throw new PgRefusal('pg-serializable', 'SERIALIZABLE', '0A000');
		}
		return { kind: 'local', tag: 'SET' };
	}
	cur.eat('local');
	cur.eat('session');
	if (cur.eat('names')) {
		const enc = cur.peek();
		const value = enc?.type === 'string' ? pgValue(enc.text) : (enc?.text ?? 'UTF8');
		if (!/^utf-?8$/i.test(value))
			throw new PgRefusal('pg-set-option', `client encoding ${value}`, '0A000');
		ctx.note('pg-set-names');
		return { kind: 'local', tag: 'SET', effect: { settings: [['client_encoding', 'UTF8']] } };
	}
	if (cur.eatAll('time', 'zone')) {
		return {
			kind: 'local',
			tag: 'SET',
			effect: { settings: [['timezone', settingValue(t.slice(cur.i))]] }
		};
	}
	if (cur.eat('transaction')) {
		if (cur.word() === 'isolation' && cur.word(2) === 'serializable') {
			throw new PgRefusal('pg-serializable', 'SERIALIZABLE', '0A000');
		}
		return { kind: 'local', tag: 'SET' };
	}
	const name = cur.name().toLowerCase();
	if (cur.peek()?.text === '.') {
		// a custom setting such as my.option is kept as written
		cur.i++;
		const rest = cur.name().toLowerCase();
		if (!cur.eat('to') && !cur.eatSym('='))
			throw new PgRefusal('pg-unknown-statement', 'expected TO', '42601');
		return {
			kind: 'local',
			tag: 'SET',
			effect: { settings: [[`${name}.${rest}`, settingValue(t.slice(cur.i))]] }
		};
	}
	if (!cur.eat('to') && !cur.eatSym('='))
		throw new PgRefusal('pg-unknown-statement', 'expected TO or =', '42601');
	const value = settingValue(t.slice(cur.i));
	if (READ_ONLY_SETTINGS.has(name)) {
		return errorPlan('55P02', `parameter "${name}" cannot be changed`);
	}
	if (!KNOWN_SETTINGS.has(name)) {
		ctx.note('pg-unknown-guc');
		return errorPlan(
			'42704',
			`unrecognized configuration parameter "${name}"`,
			'pg-unknown-guc'
		);
	}
	if (name === 'standard_conforming_strings' && value.toLowerCase() !== 'on') {
		throw new PgRefusal('pg-set-option', 'standard_conforming_strings must stay on', '0A000');
	}
	if (
		(name === 'transaction_isolation' || name === 'default_transaction_isolation') &&
		/serializable/i.test(value)
	) {
		throw new PgRefusal('pg-serializable', 'SERIALIZABLE', '0A000');
	}
	if (name === 'idle_session_timeout') ctx.note('pg-set-idle-timeout');
	if (name === 'bytea_output') {
		if (!BYTEA_OUTPUT.has(value.toLowerCase())) {
			return errorPlan(
				'22023',
				`invalid value for parameter "bytea_output": "${value}"`,
				'pg-set-option'
			);
		}
		return {
			kind: 'local',
			tag: 'SET',
			effect: { settings: [[name, value.toLowerCase()]] }
		};
	}
	return { kind: 'local', tag: 'SET', effect: { settings: [[name, value]] } };
}

function planShow(t: Tk[], ctx: PgContext): PgPlan {
	const cur = new Cursor(t);
	cur.i = 1;
	ctx.note('pg-show');
	if (cur.eatAll('transaction', 'isolation', 'level')) {
		return showRow('transaction_isolation', ctx);
	}
	const name = cur.name().toLowerCase();
	if (name === 'all') throw new PgRefusal('pg-show', 'SHOW ALL', '0A000');
	return showRow(name, ctx);
}

function showRow(name: string, ctx: PgContext): PgPlan {
	const state = ctx.state;
	let value = name === 'server_version' ? state.serverVersion : state.settings.get(name);
	if (value === undefined && (KNOWN_SETTINGS.has(name) || READ_ONLY_SETTINGS.has(name)))
		value = '';
	if (value === undefined) {
		ctx.note('pg-unknown-guc');
		return errorPlan(
			'42704',
			`unrecognized configuration parameter "${name}"`,
			'pg-unknown-guc'
		);
	}
	return {
		kind: 'local',
		tag: 'SHOW',
		result: { columns: [{ name, oid: 25 }], rows: [[value]] }
	};
}

function planReset(t: Tk[], ctx: PgContext): PgPlan {
	const cur = new Cursor(t);
	cur.i = 1;
	ctx.note('pg-set-option');
	if (cur.eat('all')) return { kind: 'local', tag: 'RESET', effect: { resetSettings: true } };
	const name = cur.name().toLowerCase();
	if (!KNOWN_SETTINGS.has(name)) {
		ctx.note('pg-unknown-guc');
		return errorPlan(
			'42704',
			`unrecognized configuration parameter "${name}"`,
			'pg-unknown-guc'
		);
	}
	return { kind: 'local', tag: 'RESET', effect: { settings: [[name, '__default__']] } };
}

function planTransaction(t: Tk[], ctx: PgContext): PgPlan {
	const w = word(t[0]) as string;
	const cur = new Cursor(t);
	cur.i = 1;
	const savepoint =
		w === 'savepoint' || w === 'release' || (w === 'rollback' && word(t[1]) === 'to');
	ctx.note(savepoint ? 'pg-savepoint' : 'pg-transaction');
	if (w === 'begin' || w === 'start') {
		if (w === 'start' && !cur.eat('transaction'))
			throw new PgRefusal('pg-unknown-statement', 'expected TRANSACTION', '42601');
		cur.eat('work');
		cur.eat('transaction');
		let readOnly = false;
		while (!cur.done) {
			if (cur.eatAll('isolation', 'level')) {
				if (cur.eat('serializable'))
					throw new PgRefusal('pg-serializable', 'SERIALIZABLE', '0A000');
				if (!cur.eat('read') && !cur.eat('repeatable'))
					throw new PgRefusal('pg-unknown-statement', 'isolation level', '42601');
				if (!cur.eat('committed')) cur.eat('uncommitted');
				cur.eat('read');
			} else if (cur.eatAll('read', 'only')) readOnly = true;
			else if (cur.eatAll('read', 'write')) readOnly = false;
			else if (cur.eatAll('not', 'deferrable') || cur.eat('deferrable')) continue;
			else if (cur.eatSym(',')) continue;
			else
				throw new PgRefusal(
					'pg-unknown-statement',
					`unexpected "${cur.peek()?.text}"`,
					'42601'
				);
		}
		return { kind: 'transaction', op: 'begin', readOnly };
	}
	if (w === 'commit' || w === 'end') {
		if (cur.eat('prepared'))
			throw new PgRefusal('pg-prepared-transaction', 'COMMIT PREPARED', '0A000');
		return { kind: 'transaction', op: 'commit' };
	}
	if (w === 'abort') return { kind: 'transaction', op: 'rollback' };
	if (w === 'rollback') {
		if (cur.eat('prepared'))
			throw new PgRefusal('pg-prepared-transaction', 'ROLLBACK PREPARED', '0A000');
		cur.eat('work');
		cur.eat('transaction');
		if (cur.eat('to')) {
			cur.eat('savepoint');
			return { kind: 'transaction', op: 'rollback-to', name: cur.name() };
		}
		return { kind: 'transaction', op: 'rollback' };
	}
	if (w === 'savepoint') return { kind: 'transaction', op: 'savepoint', name: cur.name() };
	cur.eat('savepoint');
	return { kind: 'transaction', op: 'release', name: cur.name() };
}

// #endregion

/** reads one statement and plans it; the statement has no top-level semicolon but a trailing one */
function planStatement(sql: string, state: PgState, note: (id: string) => void): PgPlan {
	if (sql.length > state.maxStatementBytes) {
		throw new PgRefusal('pg-statement-too-large', `${sql.length} bytes`, '54000');
	}
	const raw: Token[] = tokenize(sql, 'pg');
	for (const tok of raw) {
		if (tok.type !== 'error') continue;
		if (tok.text === '[' || tok.text === ']')
			throw new PgRefusal('pg-array', 'a subscript or array literal', '0A000');
		throw new PgRefusal(
			'pg-unknown-statement',
			`syntax error at or near "${tok.text.slice(0, 20)}"`,
			'42601'
		);
	}
	let t = toTk(raw);
	while (t.length > 0 && isSym(t[t.length - 1], ';')) t = t.slice(0, -1);
	if (t.some((x) => isSym(x, ';'))) {
		throw new PgRefusal('pg-multi-statement', 'one statement at a time', '42601');
	}
	if (t.length === 0) return { kind: 'local', tag: '' };
	t = dropQualifiers(t, state.schema);
	const ctx = makeContext(state, note);
	const construct = matchStatement(t);
	if (construct !== undefined) {
		note(construct.id);
		return construct.rewrite(t, 0, t.length, ctx) as PgPlan;
	}
	const w = word(t[0]);
	switch (w) {
		case 'select':
		case 'with':
		case 'values':
		case 'table':
			return planRead(t, ctx);
		case undefined:
			if (isSym(t[0], '(')) return planRead(t, ctx);
			break;
		case 'insert':
		case 'update':
		case 'delete':
			return planWrite(t, ctx);
		case 'create': {
			const kind = word(t[1]);
			const idx = kind === 'unique' || kind === 'index';
			if (idx) return planCreateIndex(t, ctx);
			return planCreateTable(t, ctx);
		}
		case 'alter':
			return word(t[1]) === 'database' ? planAlterDatabase(t, ctx) : planAlter(t, ctx);
		case 'drop':
			return planDrop(t, ctx);
		case 'truncate':
			return planTruncate(t, ctx);
		case 'comment':
			return planComment(t, ctx);
		case 'set':
			return planSet(t, ctx);
		case 'reset':
			return planReset(t, ctx);
		case 'show':
			return planShow(t, ctx);
		case 'begin':
		case 'start':
		case 'commit':
		case 'end':
		case 'rollback':
		case 'abort':
		case 'savepoint':
		case 'release':
			return planTransaction(t, ctx);
		default:
			break;
	}
	throw new PgRefusal(
		'pg-unknown-statement',
		`${t[0]?.text ?? ''} is not a statement this server runs`,
		'42601'
	);
}

/**
 * Translates one PostgreSQL statement into a plan for the SQLite host.
 *
 * It never runs SQL and never throws for a statement it does not support: that comes back as an
 * `error` plan with the SQLSTATE and the class row that refused it.
 */
export function translatePg(sql: string, state: PgState): PgTranslation {
	const classes: string[] = [];
	const note = (id: string) => {
		if (!classes.includes(id)) classes.push(id);
	};
	try {
		return { classes, plan: planStatement(sql, state, note) };
	} catch (e) {
		if (e instanceof PgRefusal) {
			note(e.id);
			return {
				classes,
				plan: { kind: 'error', sqlstate: e.sqlstate, message: e.message, refused: e.id }
			};
		}
		throw e;
	}
}

void [Cursor, identText, parseType];
