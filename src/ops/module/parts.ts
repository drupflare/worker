/**
 * Module files larger than one SQLite row, held as parts of at most {@link PART_BYTES} raw bytes.
 *
 * A row holds 2 MB, so a large file's row keeps a marker: {@link PART_MARK}, its byte length and
 * its sha256 key. The bytes sit in `cfw_source_part` under that key. The key is the content hash,
 * so a blob and a file with the same bytes share parts. Every reader goes through
 * {@link fullSource} and every writer through {@link splitSource}.
 *
 * @module
 */
import { base64ToBytes, bytesToBase64, bytesToSource, PART_MARK, sourceBytes } from './bytes';
import { digestBytes } from './integrity';
import type { RevSql } from './rev';

export { PART_MARK };

/** raw bytes per part, which keeps one base64 part under the row limit */
export const PART_BYTES = 1024 * 1024;

/** the most parts an upload may send for one file */
export const MAX_PARTS = 8;

/** a stored string up to this many UTF-8 bytes stays in its row */
const INLINE_BYTES = 1900000;

/** under this many UTF-16 units a string is at most 1.8 MB of UTF-8, so it needs no encode to fit */
const SURELY_INLINE_CHARS = 600000;

/** creates the part table when missing */
export function ensurePartTable(sql: RevSql): void {
	sql.exec(
		`CREATE TABLE IF NOT EXISTS cfw_source_part (
       key TEXT NOT NULL,
       seq INTEGER NOT NULL,
       source TEXT NOT NULL,
       PRIMARY KEY (key, seq)
     )`
	);
}

/** the byte length and key a marker names, or undefined when the string is not a marker */
export function parseMarker(stored: string): { bytes: number; key: string } | undefined {
	if (!stored.startsWith(PART_MARK)) return undefined;
	const match = /^(\d+):([0-9a-f]{64})$/.exec(stored.slice(PART_MARK.length));
	return match ? { bytes: Number(match[1]), key: match[2] as string } : undefined;
}

/**
 * The string a row stores for a source: the source itself when it fits in a row, else the marker,
 * with its bytes written as parts first.
 */
export function splitSource(sql: RevSql, source: string): string {
	if (source.length < SURELY_INLINE_CHARS) return source;
	if (new TextEncoder().encode(source).length <= INLINE_BYTES) return source;
	const raw = sourceBytes(source);
	const key = digestBytes(raw);
	for (let seq = 0, at = 0; at < raw.length; seq++, at += PART_BYTES) {
		sql.exec(
			'INSERT OR IGNORE INTO cfw_source_part (key, seq, source) VALUES (?, ?, ?)',
			key,
			seq,
			bytesToBase64(raw.subarray(at, at + PART_BYTES))
		);
	}
	return `${PART_MARK}${raw.length}:${key}`;
}

/**
 * The source a stored string stands for. A string without the mark is returned as it is. A marker
 * reads its parts in seq order; missing or short parts read as empty, which the hash check refuses.
 */
export function fullSource(sql: RevSql, stored: string): string {
	const marker = parseMarker(stored);
	if (marker === undefined) return stored;
	const rows = sql
		.exec('SELECT source FROM cfw_source_part WHERE key = ? ORDER BY seq', marker.key)
		.toArray();
	const bytes = new Uint8Array(marker.bytes);
	let at = 0;
	for (const row of rows) {
		const slice = base64ToBytes(String(row['source']));
		if (slice === undefined || at + slice.length > bytes.length) return '';
		bytes.set(slice, at);
		at += slice.length;
	}
	return at === bytes.length ? bytesToSource(bytes) : '';
}

/**
 * Deletes the parts of each key that no blob or file row still names. The scan of marker rows runs
 * only when the caller had a marker row to release, so the common path reads nothing extra.
 */
export function releaseParts(sql: RevSql, keys: readonly string[]): void {
	const candidates = new Set(keys);
	if (candidates.size === 0) return;
	for (const table of ['cfw_module_blob', 'cfw_module_file', 'cfw_lock_undo']) {
		if (!tableExists(sql, table)) continue;
		for (const key of markerKeys(sql, table, '1 = 1')) candidates.delete(key);
	}
	for (const key of candidates) sql.exec('DELETE FROM cfw_source_part WHERE key = ?', key);
}

/** the part keys of the marker rows a table holds under a condition; the caller reads them before a delete */
export function markerKeys(
	sql: RevSql,
	table: string,
	where: string,
	...bindings: unknown[]
): string[] {
	return sql
		.exec(
			`SELECT source FROM ${table} WHERE ${where} AND substr(source, 1, ?) = ?`,
			...bindings,
			PART_MARK.length,
			PART_MARK
		)
		.toArray()
		.flatMap((row) => parseMarker(String(row['source']))?.key ?? []);
}

function tableExists(sql: RevSql, table: string): boolean {
	return (
		sql
			.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
			.toArray().length > 0
	);
}
