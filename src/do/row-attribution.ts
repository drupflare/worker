import type { MeterHost } from './host';

/** how many tables the always-on tally remembers before the rest share `?other` */
export const ROWS_BY_TABLE_LIMIT = 48;

/** where capsule rows land in the per-table tally, since a packed statement names no row count */
export const CAPSULE_TABLE = '?capsule';

/** the per-table row tally and the capsule counter, on the object so a flush and a read share them */
export type AttributionHost = MeterHost & {
	rowsByTable?: Record<string, number>;
	capsuleRowsSeen?: number;
	fragment?: { stats(): unknown };
};

/** the engine's capsule row counter, or undefined on a native store or an engine that predates it */
function capsuleRowsOf(site: AttributionHost): number | undefined {
	const stats = site.fragment?.stats() as { capsuleRows?: unknown } | undefined;
	const rows = stats?.capsuleRows;
	return typeof rows === 'number' && Number.isFinite(rows) ? rows : undefined;
}

/** the table a capsule store writes its rows to; {@link foldCapsuleRows} owns those rows */
export const CAPSULE_STORE_TABLE = '__ddb_capsule';

/**
 * Charges one counted host write to the meter and the table tally. A capsule store's flush also
 * reaches the counted handle, so its `__ddb_capsule` write is skipped: the fold reads the same rows
 * from the engine's counter, and charging both doubled the meter.
 */
export function chargeHostWrite(site: AttributionHost, rows: number, table: string): void {
	if (table === CAPSULE_STORE_TABLE) return;
	site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + rows;
	noteRowsByTable(site, table, rows);
}

/** adds one write's rows to its table, bounded so a statement-text key cannot grow the map */
export function noteRowsByTable(site: AttributionHost, table: string, rows: number): void {
	if (!Number.isFinite(rows) || rows <= 0) return;
	const tally = (site.rowsByTable ??= {});
	const key =
		tally[table] !== undefined || Object.keys(tally).length < ROWS_BY_TABLE_LIMIT
			? table
			: '?other';
	tally[key] = (tally[key] ?? 0) + rows;
}

/**
 * The capsule rows the packed engine has billed since the last fold, or 0 on a native store.
 *
 * A packed statement reports `rowsWritten` 0 and bills at its flush, so the engine's own counter is
 * the only place those rows are visible. The counter belongs to one store instance and restarts at
 * zero with it, so a lower reading than the last fold means a new instance and counts whole.
 */
export function pendingCapsuleRows(site: AttributionHost): number {
	const now = capsuleRowsOf(site);
	if (now === undefined) return 0;
	const seen = site.capsuleRowsSeen ?? 0;
	return now >= seen ? now - seen : now;
}

/** moves the capsule rows billed since the last fold into the unflushed meter and the table tally */
export function foldCapsuleRows(site: AttributionHost): number {
	const delta = pendingCapsuleRows(site);
	const now = capsuleRowsOf(site);
	if (now !== undefined) site.capsuleRowsSeen = now;
	if (delta > 0) {
		site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + delta;
		noteRowsByTable(site, CAPSULE_TABLE, delta);
	}
	return delta;
}

/**
 * The tally as `/serve-stats` reports it: the heaviest tables first, and the total they sum to.
 * Folds the capsule counter first, so a packed table's rows show under `?capsule` at the moment of
 * the read and are not counted twice by the flush that follows.
 */
export function rowsByTableStats(site: AttributionHost): {
	total: number;
	tables: Record<string, number>;
} {
	foldCapsuleRows(site);
	const tally = site.rowsByTable ?? {};
	const entries = Object.entries(tally).sort((a, b) => b[1] - a[1]);
	return {
		total: entries.reduce((sum, [, rows]) => sum + rows, 0),
		tables: Object.fromEntries(entries.slice(0, 24))
	};
}
