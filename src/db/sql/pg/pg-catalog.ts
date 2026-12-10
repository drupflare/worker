import { encodeSqliteString } from '../literal';
import {
	allIndexes,
	columnOid,
	columnTypmod,
	defaultDisplay,
	formatColumnType,
	indexDefinition,
	typeInfo,
	type PgTableSchema
} from './pg-ddl';
import type { PgState } from './pg-state';

/** the OID `pg_namespace` gives the `public` schema */
export const PUBLIC_NAMESPACE_OID = 2200;

const BASE_OID = 16_384;

const sqlValue = (v: unknown): string =>
	v === null || v === undefined
		? 'NULL'
		: typeof v === 'number'
			? String(v)
			: encodeSqliteString(String(v));

/** a derived table over literal rows; SQLite cannot make an empty VALUES, so none is a false WHERE */
function derived(columns: string[], rows: unknown[][]): string {
	if (rows.length === 0) {
		return `(SELECT ${columns.map((c) => `NULL AS ${c}`).join(', ')} WHERE 0)`;
	}
	const names = columns.map((c, i) => `column${i + 1} AS ${c}`).join(', ');
	return `(SELECT ${names} FROM (VALUES ${rows.map((r) => `(${r.map(sqlValue).join(', ')})`).join(', ')}))`;
}

/** the catalog relations the translator answers, by name */
export const CATALOG_RELATIONS = new Set([
	'tables',
	'columns',
	'schemata',
	'pg_tables',
	'pg_indexes',
	'pg_class',
	'pg_namespace',
	'pg_attribute',
	'pg_attrdef',
	'pg_available_extensions',
	'pg_extension',
	'pg_proc'
]);

/** the functions the host answers for; pg_proc lists them and CREATE OR REPLACE FUNCTION accepts only these */
export const HOST_FUNCTIONS = ['rand', 'substring_index'];

/** the extensions this server can record as installed; they add no operators */
export const EXTENSION_VERSIONS: Record<string, string> = { pg_trgm: '1.6' };

/** relations of `pg_catalog` the translator names and refuses */
export const REFUSED_CATALOG_RELATIONS = new Set([
	'pg_constraint',
	'pg_index',
	'pg_type',
	'pg_description',
	'pg_sequence',
	'pg_sequences',
	'pg_trigger',
	'pg_roles',
	'pg_user',
	'pg_settings',
	'pg_stat_activity',
	'pg_database',
	'pg_locks',
	'pg_views',
	'pg_matviews',
	'pg_depend',
	'pg_authid'
]);

/** the stable OID of a table within one database state */
export function tableOid(state: PgState, name: string): number | undefined {
	let n = 0;
	for (const key of state.db.catalog.keys()) {
		if (key === name) return BASE_OID + n * 8;
		n++;
	}
	return undefined;
}

function tables(state: PgState): PgTableSchema[] {
	return [...state.db.catalog.values()];
}

/**
 * The SQL of a catalog relation as a derived table over the catalog, or undefined when the
 * name is not one the translator serves.
 *
 * `schema` is `information_schema`, `pg_catalog` or undefined for a bare name. A bare
 * `tables` or `columns` is not a catalog relation: only the `information_schema` spelling is.
 */
export function catalogRelation(
	schema: string | undefined,
	name: string,
	state: PgState
): string | undefined {
	const info = schema === 'information_schema';
	if (info && name === 'tables') {
		return derived(
			['table_catalog', 'table_schema', 'table_name', 'table_type', 'is_insertable_into'],
			tables(state).map((t) => [state.database, state.schema, t.name, 'BASE TABLE', 'YES'])
		);
	}
	if (info && name === 'columns') {
		const rows: unknown[][] = [];
		for (const t of tables(state)) {
			t.columns.forEach((c, i) => {
				const ti = typeInfo(c.type);
				rows.push([
					state.database,
					state.schema,
					t.name,
					c.name,
					i + 1,
					defaultDisplay(t.name, c) ?? null,
					c.notNull ? 'NO' : 'YES',
					ti.kind === 'vector' ? 'USER-DEFINED' : ti.format.replace(/\(.*$/, ''),
					c.length ?? null,
					c.type === 'integer'
						? 32
						: c.type === 'bigint'
							? 64
							: c.type === 'smallint'
								? 16
								: (c.precision ?? null),
					c.scale ?? null,
					ti.udt
				]);
			});
		}
		return derived(
			[
				'table_catalog',
				'table_schema',
				'table_name',
				'column_name',
				'ordinal_position',
				'column_default',
				'is_nullable',
				'data_type',
				'character_maximum_length',
				'numeric_precision',
				'numeric_scale',
				'udt_name'
			],
			rows
		);
	}
	if (info && name === 'schemata') {
		return derived(
			['catalog_name', 'schema_name', 'schema_owner'],
			[[state.database, state.schema, state.user]]
		);
	}
	if (info) return undefined;
	if (name === 'pg_tables') {
		return derived(
			['schemaname', 'tablename', 'tableowner', 'hasindexes'],
			tables(state).map((t) => [
				state.schema,
				t.name,
				state.user,
				allIndexes(t).length > 0 ? 1 : 0
			])
		);
	}
	if (name === 'pg_indexes') {
		const rows: unknown[][] = [];
		for (const t of tables(state)) {
			for (const ix of allIndexes(t)) {
				rows.push([state.schema, t.name, ix.name, indexDefinition(t.name, ix)]);
			}
		}
		return derived(['schemaname', 'tablename', 'indexname', 'indexdef'], rows);
	}
	if (name === 'pg_class') {
		const rows: unknown[][] = [];
		for (const t of tables(state)) {
			rows.push([tableOid(state, t.name), t.name, PUBLIC_NAMESPACE_OID, 'r']);
		}
		return derived(['oid', 'relname', 'relnamespace', 'relkind'], rows);
	}
	if (name === 'pg_namespace') {
		return derived(['oid', 'nspname'], [[PUBLIC_NAMESPACE_OID, state.schema]]);
	}
	if (name === 'pg_attribute') {
		const rows: unknown[][] = [];
		for (const t of tables(state)) {
			t.columns.forEach((c, i) => {
				rows.push([
					tableOid(state, t.name),
					c.name,
					i + 1,
					columnOid(c),
					columnTypmod(c),
					0,
					c.notNull ? 1 : 0,
					formatColumnType(c)
				]);
			});
		}
		return derived(
			[
				'attrelid',
				'attname',
				'attnum',
				'atttypid',
				'atttypmod',
				'attisdropped',
				'attnotnull',
				'cfw_type'
			],
			rows
		);
	}
	if (name === 'pg_attrdef') {
		const rows: unknown[][] = [];
		for (const t of tables(state)) {
			t.columns.forEach((c, i) => {
				const d = defaultDisplay(t.name, c);
				if (d !== undefined) rows.push([tableOid(state, t.name), i + 1, d]);
			});
		}
		return derived(['adrelid', 'adnum', 'adbin'], rows);
	}
	if (name === 'pg_available_extensions') {
		return derived(
			['name', 'default_version', 'installed_version', 'comment'],
			Object.entries(EXTENSION_VERSIONS).map(([n, v]) => [
				n,
				v,
				state.db.extensions.has(n) ? v : null,
				`${n} extension`
			])
		);
	}
	if (name === 'pg_extension') {
		return derived(
			['oid', 'extname', 'extversion'],
			[...state.db.extensions].map((n, i) => [
				BASE_OID + 8 * i,
				n,
				EXTENSION_VERSIONS[n] ?? null
			])
		);
	}
	if (name === 'pg_proc') {
		return derived(
			['oid', 'proname', 'pronamespace', 'prokind'],
			HOST_FUNCTIONS.map((n, i) => [BASE_OID + 8 * i, n, PUBLIC_NAMESPACE_OID, 'f'])
		);
	}
	return undefined;
}

/** `'schema.table'::regclass` as a scalar subquery that answers the table's OID, or NULL */
export function regclassLookup(operand: string, state: PgState): string {
	const catalog = state.db.catalog;
	if (catalog.size === 0) return 'NULL';
	const rows: unknown[][] = [];
	for (const t of catalog.values()) rows.push([tableOid(state, t.name), t.name]);
	const stripped = `replace(replace(lower(${operand}), '"', ''), '${state.schema}.', '')`;
	return `(SELECT c.oid FROM ${derived(['oid', 'relname'], rows)} AS c WHERE c.relname = ${stripped})`;
}

/** `format_type(oid, typmod)` as a CASE over the types the catalog can hold */
export function formatTypeExpr(oid: string, typmod: string): string {
	const seen = new Set<number>();
	const arms: string[] = [];
	for (const key of [
		'smallint',
		'integer',
		'bigint',
		'real',
		'double precision',
		'numeric',
		'text',
		'varchar',
		'character',
		'name',
		'boolean',
		'bytea',
		'uuid',
		'timestamp',
		'timestamptz',
		'date',
		'time',
		'json',
		'jsonb',
		'oid'
	]) {
		const t = typeInfo(key);
		if (seen.has(t.oid)) continue;
		seen.add(t.oid);
		const fmt = encodeSqliteString(t.format);
		if (key === 'varchar' || key === 'character') {
			arms.push(
				`WHEN ${t.oid} THEN ${fmt} || CASE WHEN ${typmod} >= 4 THEN '(' || (${typmod} - 4) || ')' ELSE '' END`
			);
		} else arms.push(`WHEN ${t.oid} THEN ${fmt}`);
	}
	return `(CASE ${oid} ${arms.join(' ')} END)`;
}
