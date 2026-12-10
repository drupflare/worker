import { identName, type ColumnDef } from './ddl';
import { tokenize, type Token } from './lexer';
import type { MysqlState } from './translate';

/**
 * The MySQL field type of each result column, as mysqli names it (the `MYSQLI_TYPE_` suffix).
 *
 * Two rules, in order. A statement that is a bare projection of one catalogued table (`SELECT a, b
 * FROM t`, no alias, no join, no `*`) takes each column's type from the stored definition. Any
 * other column takes the SQLite value class of its first non-NULL value: an integer is LONGLONG,
 * a real is DOUBLE, text is VAR_STRING and a blob is BLOB. With no non-NULL value the column is
 * VAR_STRING. A real with a whole value reads as an integer, because the bridge carries both as
 * one JS number, so that case is a known ceiling.
 */
export function columnTypes(
	mysqlSql: string,
	columns: readonly string[],
	rows: readonly unknown[][],
	state: MysqlState
): string[] {
	const fromCatalog = catalogTypes(mysqlSql, columns.length, state);
	return columns.map((_, i) => fromCatalog?.[i] ?? valueType(rows, i));
}

const INTEGER_TYPES: Record<string, string> = {
	tinyint: 'TINY',
	smallint: 'SHORT',
	mediumint: 'INT24',
	int: 'LONG',
	integer: 'LONG',
	bigint: 'LONGLONG'
};

const BLOB_TYPES = new Set([
	'tinytext',
	'text',
	'mediumtext',
	'longtext',
	'tinyblob',
	'blob',
	'mediumblob',
	'longblob'
]);

/** the mysqli field type of one stored column */
export function mysqlTypeOf(column: ColumnDef): string {
	const base = column.base;
	if (INTEGER_TYPES[base] !== undefined) return INTEGER_TYPES[base];
	if (base === 'decimal' || base === 'numeric' || base === 'dec') {
		return `NEWDECIMAL:${/,\s*(\d+)\s*\)/.exec(column.type)?.[1] ?? '0'}`;
	}
	if (base === 'float') return 'FLOAT';
	if (base === 'double' || base === 'real') return 'DOUBLE';
	if (base === 'date') return 'DATE';
	if (base === 'datetime') return 'DATETIME';
	if (base === 'timestamp') return 'TIMESTAMP';
	if (base === 'time') return 'TIME';
	if (base === 'year') return 'YEAR';
	if (base === 'json') return 'JSON';
	if (base === 'bit') return 'BIT';
	if (BLOB_TYPES.has(base)) return 'BLOB';
	if (base === 'char' || base === 'binary') return 'STRING';
	return 'VAR_STRING';
}

function valueType(rows: readonly unknown[][], i: number): string {
	for (const row of rows) {
		const v = row[i];
		if (v === null || v === undefined) continue;
		if (typeof v === 'number') return Number.isInteger(v) ? 'LONGLONG' : 'DOUBLE';
		if (typeof v === 'string') return 'VAR_STRING';
		if (v instanceof ArrayBuffer) return 'BLOB';
		return 'VAR_STRING';
	}
	return 'VAR_STRING';
}

const isWord = (t: Token | undefined, word: string): boolean =>
	t?.type === 'identifier' && t.text.toUpperCase() === word;

const isName = (t: Token | undefined): boolean =>
	t?.type === 'identifier' || t?.type === 'quoted_identifier';

const CLAUSES = new Set(['WHERE', 'ORDER', 'GROUP', 'LIMIT', 'HAVING']);

/** the catalog type of each projected column, or undefined when the statement is not a bare projection */
function catalogTypes(mysqlSql: string, count: number, state: MysqlState): string[] | undefined {
	const t = tokenize(mysqlSql).filter((x) => x.type !== 'whitespace' && x.type !== 'comment');
	if (!isWord(t[0], 'SELECT')) return undefined;
	const from = t.findIndex((x, i) => i > 0 && isWord(x, 'FROM'));
	if (from < 0 || !isName(t[from + 1])) return undefined;
	const table = identName(t[from + 1] as Token);
	const after = t[from + 2];
	if (
		after !== undefined &&
		!(after.type === 'identifier' && CLAUSES.has(after.text.toUpperCase()))
	)
		return undefined;
	const schema = state.db.catalog.get(table.toLowerCase());
	if (schema === undefined) return undefined;

	const items = t.slice(1, from);
	const names: { qualifier?: string; name: string }[] = [];
	for (let i = 0; i < items.length;) {
		if (!isName(items[i])) return undefined;
		const first = identName(items[i] as Token);
		if (items[i + 1]?.type === 'operator' && items[i + 1]?.text === '.') {
			if (!isName(items[i + 2])) return undefined;
			names.push({ qualifier: first, name: identName(items[i + 2] as Token) });
			i += 3;
		} else {
			names.push({ name: first });
			i += 1;
		}
		if (i === items.length) break;
		if (items[i]?.type !== 'punct' || items[i]?.text !== ',') return undefined;
		i += 1;
	}
	if (names.length !== count) return undefined;

	const out: string[] = [];
	for (const { qualifier, name } of names) {
		if (qualifier !== undefined && qualifier.toLowerCase() !== table.toLowerCase())
			return undefined;
		const column = schema.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
		if (column === undefined) return undefined;
		out.push(mysqlTypeOf(column));
	}
	return out;
}
