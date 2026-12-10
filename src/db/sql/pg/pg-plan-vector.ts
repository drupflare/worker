import { PgRefusal } from './pg-classes';
import { callArgs, isSym, mk, pgStringValue, word, type PgContext, type Tk } from './pg-constructs';
import { identText, typeInfo, type PgColumn, type PgTableSchema } from './pg-ddl';
import type { CountArg, PgPlan, ReplyColumn } from './pg-state';
import { parseVector, VECTOR_CHUNK_ROWS, VectorError, type VectorMetric } from './pg-vector';

/** what the planner takes from the translator, which imports this module */
export interface VectorDeps {
	scopeOf(t: Tk[]): { tables: PgTableSchema[] };
	finish(t: Tk[]): string;
	describe(t: Tk[]): ReplyColumn[] | undefined;
}

const METRICS: Record<string, VectorMetric> = { '<->': 'l2', '<=>': 'cosine', '<#>': 'ip' };

interface Occurrence {
	lo: number;
	hi: number;
	metric: VectorMetric;
	/** the column reference as written, folded */
	column: string;
	qualifier?: string;
	query: { kind: 'param'; index: number } | { kind: 'value'; value: number[] };
	dims?: number;
}

const refuse = (detail: string): never => {
	throw new PgRefusal('pg-distance-shape', detail, '0A000');
};

/** a column reference ending at `end` (exclusive), as [start, qualifier, name] */
function columnBefore(
	t: Tk[],
	end: number
): { lo: number; name: string; qualifier?: string } | undefined {
	const last = t[end - 1];
	if (last === undefined || !['identifier', 'quoted_identifier'].includes(last.type))
		return undefined;
	if (
		end >= 3 &&
		isSym(t[end - 2], '.') &&
		['identifier', 'quoted_identifier'].includes((t[end - 3] as Tk).type)
	) {
		return { lo: end - 3, name: identText(last), qualifier: identText(t[end - 3] as Tk) };
	}
	return { lo: end - 1, name: identText(last) };
}

/** a column reference starting at `at` */
function columnAfter(
	t: Tk[],
	at: number
): { hi: number; name: string; qualifier?: string } | undefined {
	const first = t[at];
	if (first === undefined || !['identifier', 'quoted_identifier'].includes(first.type))
		return undefined;
	if (
		isSym(t[at + 1], '.') &&
		t[at + 2] !== undefined &&
		['identifier', 'quoted_identifier'].includes((t[at + 2] as Tk).type)
	) {
		return { hi: at + 3, name: identText(t[at + 2] as Tk), qualifier: identText(first) };
	}
	return { hi: at + 1, name: identText(first) };
}

/** the vector operand starting at `at`: a parameter or string with an optional `::vector(n)` */
function vectorAfter(
	t: Tk[],
	at: number
): { hi: number; query: Occurrence['query']; dims?: number } | undefined {
	const v = t[at];
	if (v === undefined || (v.type !== 'parameter' && v.type !== 'string')) return undefined;
	let hi = at + 1;
	let dims: number | undefined;
	if (isSym(t[hi], '::') && word(t[hi + 1]) === 'vector') {
		hi += 2;
		if (isSym(t[hi], '(')) {
			dims = Number((t[hi + 1] as Tk).text);
			hi = callArgs(t, hi).end;
		}
	}
	return { hi, query: queryOf(v), ...(dims === undefined ? {} : { dims }) };
}

function queryOf(v: Tk): Occurrence['query'] {
	if (v.type === 'parameter') return { kind: 'param', index: Number(v.text.slice(1)) };
	try {
		return { kind: 'value', value: [...parseVector(pgStringValue(v.text))] };
	} catch (e) {
		if (e instanceof VectorError)
			throw new PgRefusal('pg-vector-literal', e.message, e.sqlstate);
		throw e;
	}
}

/** the vector operand that ends at `end`, read backwards, for `vec <-> column` */
function vectorBefore(
	t: Tk[],
	end: number
): { lo: number; query: Occurrence['query']; dims?: number } | undefined {
	let k = end;
	let dims: number | undefined;
	if (isSym(t[k - 1], ')')) {
		const n = t[k - 2];
		if (n?.type === 'number' && isSym(t[k - 3], '(')) {
			dims = Number(n.text);
			k -= 3;
		}
	}
	if (word(t[k - 1]) !== 'vector' || !isSym(t[k - 2], '::')) return undefined;
	const v = t[k - 3];
	if (v === undefined || (v.type !== 'parameter' && v.type !== 'string')) return undefined;
	return { lo: k - 3, query: queryOf(v), ...(dims === undefined ? {} : { dims }) };
}

function findOccurrences(t: Tk[]): Occurrence[] {
	const out: Occurrence[] = [];
	t.forEach((tok, d) => {
		if (tok.type !== 'operator' || METRICS[tok.text] === undefined) return;
		const metric = METRICS[tok.text] as VectorMetric;
		const col = columnBefore(t, d);
		const vec = col === undefined ? undefined : vectorAfter(t, d + 1);
		if (col !== undefined && vec !== undefined) {
			out.push({
				lo: col.lo,
				hi: vec.hi,
				metric,
				column: col.name,
				...(col.qualifier === undefined ? {} : { qualifier: col.qualifier }),
				query: vec.query,
				...(vec.dims === undefined ? {} : { dims: vec.dims })
			});
			return;
		}
		const right = columnAfter(t, d + 1);
		const left = vectorBefore(t, d);
		if (right !== undefined && left !== undefined) {
			out.push({
				lo: left.lo,
				hi: right.hi,
				metric,
				column: right.name,
				...(right.qualifier === undefined ? {} : { qualifier: right.qualifier }),
				query: left.query,
				...(left.dims === undefined ? {} : { dims: left.dims })
			});
			return;
		}
		refuse(
			`${tok.text} needs a vector column on one side and a vector literal or parameter on the other`
		);
	});
	return out;
}

const END_WORDS = new Set([
	'group',
	'order',
	'limit',
	'offset',
	'having',
	'union',
	'intersect',
	'except',
	'window',
	'for',
	'fetch',
	'returning'
]);

/** reads `LIMIT n` or `OFFSET n` at depth 0 of the whole statement */
function countArg(t: Tk[], name: 'limit' | 'offset'): CountArg | undefined {
	let depth = 0;
	for (let i = 0; i < t.length; i++) {
		const tok = t[i] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) depth--;
		else if (depth === 0 && word(tok) === name) {
			const v = t[i + 1];
			if (v?.type === 'number' && /^\d+$/.test(v.text))
				return { kind: 'literal', value: Number(v.text) };
			if (v?.type === 'parameter') return { kind: 'param', index: Number(v.text.slice(1)) };
			if (word(v) === 'all') return undefined;
			return refuse(`${name.toUpperCase()} must be a number or a parameter`);
		}
	}
	return undefined;
}

/**
 * Plans a SELECT that uses `<->`, `<=>` or `<#>`.
 *
 * The distance cannot be computed by SQLite, so the statement runs in two phases. The host reads
 * `rowid` and the vector of the rows the filter keeps, 256 rows a chunk, scores them and keeps
 * the nearest `offset + limit`. Then it runs the original statement with each distance
 * expression replaced by a lookup in a JSON object of those scores and with the rows held to
 * those ids (one `json_each(?)` parameter), so ORDER BY, LIMIT, OFFSET and any wrapping query
 * run unchanged in SQLite. Supported: one table, no join, the distance in the select list or
 * the ORDER BY, and the same distance expression everywhere.
 */
export function planVector(t: Tk[], ctx: PgContext, deps: VectorDeps): PgPlan {
	const occ = findOccurrences(t);
	if (occ.length === 0) return refuse('no distance expression');
	const first = occ[0] as Occurrence;
	for (const o of occ) {
		const same =
			o.metric === first.metric &&
			o.column === first.column &&
			o.qualifier === first.qualifier &&
			JSON.stringify(o.query) === JSON.stringify(first.query);
		if (!same) refuse('one statement can score against one vector and one column');
	}
	ctx.note(
		first.metric === 'l2'
			? 'pg-distance-l2'
			: first.metric === 'cosine'
				? 'pg-distance-cosine'
				: 'pg-distance-ip'
	);
	// the select that holds the first occurrence
	let depth = 0;
	let selIdx = -1;
	for (let k = first.lo - 1; k >= 0; k--) {
		const tok = t[k] as Tk;
		if (isSym(tok, ')')) depth++;
		else if (isSym(tok, '(')) {
			if (depth === 0) {
				refuse('the distance is inside an expression it cannot plan around');
			}
			depth--;
		} else if (depth === 0 && word(tok) === 'select') {
			selIdx = k;
			break;
		}
	}
	if (selIdx < 0) refuse('no SELECT around the distance');
	let fromIdx = -1;
	depth = 0;
	for (let k = selIdx + 1; k < t.length; k++) {
		const tok = t[k] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0 && word(tok) === 'from') {
			fromIdx = k;
			break;
		}
	}
	if (fromIdx < 0) refuse('a distance needs a FROM table');
	const nameTok = t[fromIdx + 1];
	if (nameTok === undefined || !['identifier', 'quoted_identifier'].includes(nameTok.type)) {
		refuse('the FROM item is not a table');
	}
	const table = identText(t[fromIdx + 1] as Tk);
	let after = fromIdx + 2;
	let alias: string | undefined;
	if (word(t[after]) === 'as') {
		alias = identText(t[after + 1] as Tk);
		after += 2;
	} else if (
		t[after]?.type === 'identifier' &&
		![
			'where',
			'group',
			'order',
			'limit',
			'offset',
			'having',
			'union',
			'intersect',
			'except',
			'window',
			'for',
			'fetch',
			'returning'
		].includes((t[after] as Tk).text.toLowerCase())
	) {
		alias = identText(t[after] as Tk);
		after += 1;
	}
	const next = t[after];
	if (next !== undefined && !isSym(next, ')') && !isSym(next, ';')) {
		const w = word(next);
		if (w === undefined || !(w === 'where' || END_WORDS.has(w)))
			refuse('a join or a second table');
	}
	const schema = ctx.state.db.catalog.get(table);
	const column: PgColumn | undefined = schema?.columns.find((c) => c.name === first.column);
	if (schema === undefined || column === undefined || typeInfo(column.type).kind !== 'vector') {
		throw new PgRefusal(
			'pg-distance-shape',
			`"${first.column}" is not a vector column of "${table}"`,
			'42883'
		);
	}
	if (first.qualifier !== undefined && first.qualifier !== table && first.qualifier !== alias) {
		refuse(`the column qualifier "${first.qualifier}" is not the FROM table`);
	}
	const dims = first.dims ?? column.dims;
	// where the WHERE of this select begins and ends
	let whereIdx = -1;
	let whereEnd = after;
	if (word(t[after]) === 'where') {
		whereIdx = after;
		depth = 0;
		whereEnd = t.length;
		for (let k = after + 1; k < t.length; k++) {
			const tok = t[k] as Tk;
			if (isSym(tok, '(')) depth++;
			else if (isSym(tok, ')')) {
				if (depth === 0) {
					whereEnd = k;
					break;
				}
				depth--;
			} else if (
				depth === 0 &&
				(isSym(tok, ';') || (word(tok) !== undefined && END_WORDS.has(word(tok) as string)))
			) {
				whereEnd = k;
				break;
			}
		}
		for (const o of occ)
			if (o.lo >= whereIdx && o.hi <= whereEnd) refuse('a distance in WHERE');
	}
	const rowidRef = `${alias === undefined ? '`' + table + '`' : '`' + alias + '`'}.rowid`;
	// aliases of the items that hold a distance, to read ORDER BY against
	const aliases = new Set<string>();
	{
		let d = 0;
		let start = selIdx + 1;
		const flush = (end: number) => {
			const item = t.slice(start, end);
			if (occ.some((o) => o.lo >= start && o.hi <= end)) {
				const n = item.length;
				if (n >= 3 && word(item[n - 2]) === 'as') aliases.add(identText(item[n - 1] as Tk));
				else if (
					n >= 2 &&
					item[n - 1]?.type === 'identifier' &&
					occ.some((o) => o.hi === start + n - 1)
				) {
					aliases.add(identText(item[n - 1] as Tk));
				}
			}
		};
		for (let k = selIdx + 1; k <= fromIdx; k++) {
			const tok = t[k] as Tk;
			if (isSym(tok, '(')) d++;
			else if (isSym(tok, ')')) d--;
			else if (d === 0 && (isSym(tok, ',') || k === fromIdx)) {
				flush(k);
				start = k + 1;
			}
		}
	}
	// the outermost ORDER BY: is it by distance, and which way
	let orderedByDistance = false;
	let descending = false;
	depth = 0;
	for (let k = 0; k < t.length; k++) {
		const tok = t[k] as Tk;
		if (isSym(tok, '(')) depth++;
		else if (isSym(tok, ')')) depth--;
		else if (depth === 0 && word(tok) === 'order' && word(t[k + 1]) === 'by') {
			let e = k + 2;
			let d2 = 0;
			for (; e < t.length; e++) {
				const x = t[e] as Tk;
				if (isSym(x, '(')) d2++;
				else if (isSym(x, ')')) {
					if (d2 === 0) break;
					d2--;
				} else if (
					d2 === 0 &&
					(isSym(x, ',') ||
						isSym(x, ';') ||
						['limit', 'offset', 'fetch', 'for'].includes(word(x) ?? ''))
				)
					break;
			}
			const item = t.slice(k + 2, e);
			orderedByDistance =
				occ.some((o) => o.lo >= k + 2 && o.hi <= e) ||
				item.some((x) => x.type === 'identifier' && aliases.has(identText(x)));
			descending = word(item[item.length - 1]) === 'desc';
			break;
		}
	}
	const limit = countArg(t, 'limit');
	const offset = countArg(t, 'offset');
	// edits, applied from the end so the indexes stay valid
	const edits: { lo: number; hi: number; repl: Tk[] }[] = [];
	for (const o of occ) {
		edits.push({
			lo: o.lo,
			hi: o.hi,
			repl: [
				mk(
					`json_extract(?DIST, '$."' || ${rowidRef} || '"')`,
					'identifier',
					(t[o.lo] as Tk).ws
				)
			]
		});
	}
	const restriction = [mk(`${rowidRef} IN (SELECT value FROM json_each(?IDS))`)];
	if (whereIdx >= 0) {
		edits.push({ lo: whereIdx + 1, hi: whereIdx + 1, repl: [mk('(', 'punct')] });
		edits.push({
			lo: whereEnd,
			hi: whereEnd,
			repl: [mk(')', 'punct', false), mk('AND'), ...restriction]
		});
	} else {
		edits.push({ lo: after, hi: after, repl: [mk('WHERE'), ...restriction] });
	}
	edits.sort((a, b) => b.lo - a.lo || b.hi - a.hi);
	let t2 = t.slice();
	for (const e of edits) t2 = [...t2.slice(0, e.lo), ...e.repl, ...t2.slice(e.hi)];
	// the candidate read: the rows the original filter keeps, after a rowid cursor
	const filter = whereIdx >= 0 ? t.slice(whereIdx + 1, whereEnd) : [];
	const probe = { ...ctx, params: { max: 0, transforms: [] as typeof ctx.params.transforms } };
	probe.rewrite = ctx.rewrite;
	const savedMax = ctx.params.max;
	ctx.params.max = 0;
	const filterSql = filter.length === 0 ? '' : ctx.text(ctx.rewrite(filter as Tk[]));
	const candidateMax = ctx.params.max;
	ctx.params.max = savedMax;
	const afterIndex = candidateMax + 1;
	const col = `\`${first.column.replaceAll('`', '``')}\``;
	const candidateSql = `SELECT rowid, ${col} FROM \`${table.replaceAll('`', '``')}\` WHERE ${filterSql === '' ? '' : `(${filterSql}) AND `}rowid > ?${afterIndex} ORDER BY rowid LIMIT ${VECTOR_CHUNK_ROWS}`;
	// the final statement
	let finalSql = deps.finish(t2);
	const base = Math.max(
		ctx.params.max,
		first.query.kind === 'param' ? first.query.index : 0,
		...ctx.params.transforms.map((x) => x.index)
	);
	const idsIndex = base + 1;
	const distIndex = base + 2;
	finalSql = finalSql.replaceAll('?IDS', `?${idsIndex}`).replaceAll('?DIST', `?${distIndex}`);
	const columns = deps.describe(t);
	const reply = columns?.map((c) => c);
	const plan: PgPlan = {
		kind: 'read',
		step: { sql: finalSql, uses: distIndex },
		params: Math.max(ctx.params.max, first.query.kind === 'param' ? first.query.index : 0),
		transforms: ctx.params.transforms,
		vector: {
			metric: first.metric,
			table,
			column: first.column,
			query: first.query,
			candidate: { sql: candidateSql, uses: afterIndex },
			final: { sql: finalSql, uses: distIndex },
			idsIndex,
			distIndex,
			...(dims === undefined ? {} : { dims }),
			...(orderedByDistance && limit !== undefined ? { limit } : {}),
			...(orderedByDistance && limit !== undefined && offset !== undefined ? { offset } : {})
		}
	};
	if (reply !== undefined) plan.columns = reply;
	if (orderedByDistance) (plan.vector as { descending?: boolean }).descending = descending;
	return plan;
}
