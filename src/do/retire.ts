import type { SitePhpDurableObject } from '../site-do';
import { keelTrace } from './keel-trace';
import { clearStreamRoot } from './paged-cut';

/** retired rows deleted inside each later commit; bounded so the commit stays in the per-commit regime */
export const REAP_ROWS_PER_COMMIT = 64;

const RETIRED = '_retired_';

/**
 * Retires every checkpoint table by renaming it, one schema statement each, so a finish or an abandon
 * never deletes a chain's rows in its own commit. The next chain creates fresh tables. A reset after
 * the rename leaves only retired tables, which the reaper finds by name.
 */
export function retireCheckpoints(
	site: SitePhpDurableObject,
	flatTables: readonly string[] = []
): number {
	const stamp = site.nowMs();
	let renamed = 0;
	for (const table of [...flatTables, 'cfw_pg_epoch']) {
		if (!site.hasTable(table)) continue;
		site.sql.exec(`ALTER TABLE ${table} RENAME TO ${table}${RETIRED}${stamp}_${renamed}`);
		renamed++;
	}
	clearStreamRoot(site);
	keelTrace(site, 'checkpoints-retired', { tables: renamed });
	return renamed;
}

/** deletes at most `maxRows` rows of retired tables and drops a table once it is empty */
export function reapRetired(site: SitePhpDurableObject, maxRows: number): number {
	let left = maxRows;
	let reaped = 0;
	const rows = site.sql
		.exec(
			"SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'",
			`%\\${RETIRED}%`
		)
		.toArray();
	for (const row of rows) {
		if (left <= 0) break;
		const name = String(row['name']);
		// N17: rows go by key in bounded batches whatever the table's kind; a table is dropped only once a
		// batch finds it empty (a drop of a full flushed table costs about 15 ms per MiB, run P)
		const key = /WITHOUT ROWID/i.test(String(row['sql'] ?? ''))
			? primaryKeyOf(site, name)
			: 'rowid';
		const cursor = site.sql.exec(
			`DELETE FROM ${name} WHERE (${key}) IN (SELECT ${key} FROM ${name} LIMIT ${left})`
		);
		// the count is read after the cursor is consumed, as `deleteStaged` does
		cursor.toArray();
		const n = cursor.rowsWritten ?? 0;
		left -= n;
		reaped += n;
		if (n === 0) site.sql.exec(`DROP TABLE ${name}`);
	}
	if (reaped > 0) keelTrace(site, 'checkpoints-reaped', { rows: reaped });
	return reaped;
}

/** N17: the primary key columns of a table, for a bounded delete of a `WITHOUT ROWID` table */
export function primaryKeyOf(site: SitePhpDurableObject, table: string): string {
	const cols = site.sql
		.exec(`PRAGMA table_info(${table})`)
		.toArray()
		.filter((c) => Number(c['pk']) > 0)
		.sort((a, b) => Number(a['pk']) - Number(b['pk']))
		.map((c) => String(c['name']));
	return cols.length > 0 ? cols.join(', ') : 'rowid';
}
