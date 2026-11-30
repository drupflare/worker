import type { ServeDo } from './serve-do';

/** the tables a request can change, each as a query of key and value; watchdog and cfw_page are volatile and left out */
const ROWS: Record<string, string> = {
	config: "SELECT collection || '/' || name AS k, data AS v FROM config",
	key_value: "SELECT collection || '/' || name AS k, value AS v FROM key_value",
	users_field_data:
		"SELECT uid AS k, name || '|' || status || '|' || ifnull(mail,'') AS v FROM users_field_data",
	node_field_data:
		"SELECT nid AS k, vid || '|' || type || '|' || title || '|' || status AS v FROM node_field_data",
	node__body: 'SELECT entity_id AS k, body_value AS v FROM node__body',
	path_alias: "SELECT id AS k, path || '|' || alias AS v FROM path_alias",
	router: 'SELECT name AS k, route AS v FROM router',
	step_probe: 'SELECT rowid AS k, v AS v FROM step_probe'
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** FNV-1a over a string, as 8 hex digits */
function fnv(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, '0');
}

/** a column as text; a blob is read byte for byte, since serialized PHP carries NULs */
function cell(v: unknown): string {
	if (v === null || v === undefined) return '';
	if (v instanceof ArrayBuffer) {
		let out = '';
		for (const byte of new Uint8Array(v)) out += String.fromCharCode(byte);
		return out;
	}
	return String(v);
}

/** one table's rows as an order-free digest, with uuids masked since two installs mint their own */
export type TableDigest = { n: number; d: string };

/** the digest of every table in {@link ROWS} that exists */
export function digestTables(site: ServeDo): Record<string, TableDigest> {
	const out: Record<string, TableDigest> = {};
	for (const [table, query] of Object.entries(ROWS)) {
		const present = site.sql
			.exec("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?", table)
			.toArray();
		if (present.length === 0) continue;
		const rows = site.sql.exec(query).toArray() as { k: unknown; v: unknown }[];
		const hashes = rows
			.map((r) =>
				fnv(`${cell(r.k).replace(UUID, 'UUID')}=${cell(r.v).replace(UUID, 'UUID')}`)
			)
			.sort();
		out[table] = { n: rows.length, d: fnv(hashes.join(',')) };
	}
	return out;
}

/** the tables whose row count or digest differ between two runs; empty means equal */
export function differing(
	a: Record<string, TableDigest>,
	b: Record<string, TableDigest>
): string[] {
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
		(t) => a[t]?.n !== b[t]?.n || a[t]?.d !== b[t]?.d
	);
}
