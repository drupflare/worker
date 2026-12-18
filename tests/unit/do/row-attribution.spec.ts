import { describe, expect, it } from 'vitest';
import { countingSql, countingStorage } from '../../../src/db/write/tally';
import {
	CAPSULE_STORE_TABLE,
	CAPSULE_TABLE,
	chargeHostWrite,
	foldCapsuleRows,
	noteRowsByTable,
	pendingCapsuleRows,
	ROWS_BY_TABLE_LIMIT,
	rowsByTableStats,
	type AttributionHost
} from '../../../src/do/row-attribution';

const host = (capsuleRows?: number | null): AttributionHost =>
	({
		fragment: { stats: () => ({ capsuleRows }) }
	}) as unknown as AttributionHost;

describe('the host write charge', () => {
	it('charges a counted write to the meter and its table', () => {
		const site = host();
		chargeHostWrite(site, 3, 'cfw_page');
		chargeHostWrite(site, 2, 'cfw_page');
		expect(site.rowsSinceFlush).toBe(5);
		expect(site.rowsByTable).toEqual({ cfw_page: 5 });
	});

	it('leaves a capsule store flush to the fold, so its rows are counted once', () => {
		let rows = 5;
		const site = { fragment: { stats: () => ({ capsuleRows: rows }) } } as AttributionHost;
		chargeHostWrite(site, 5, CAPSULE_STORE_TABLE);
		expect(site.rowsSinceFlush).toBeUndefined();
		expect(foldCapsuleRows(site)).toBe(5);
		expect(site.rowsSinceFlush).toBe(5);
		rows = 6;
		expect(foldCapsuleRows(site)).toBe(1);
		expect(site.rowsSinceFlush).toBe(6);
	});
});

describe('the per-table row tally', () => {
	it('adds each write to its table and ignores a write of no rows', () => {
		const site = host();
		noteRowsByTable(site, 'cfw_page', 3);
		noteRowsByTable(site, 'cfw_page', 2);
		noteRowsByTable(site, 'cfw_meta', 0);
		expect(site.rowsByTable).toEqual({ cfw_page: 5 });
	});

	it('shares one bucket among the tables past its limit', () => {
		const site = host();
		for (let i = 0; i < ROWS_BY_TABLE_LIMIT + 5; i++) noteRowsByTable(site, `t${i}`, 1);
		noteRowsByTable(site, 't0', 1);
		expect(Object.keys(site.rowsByTable!)).toHaveLength(ROWS_BY_TABLE_LIMIT + 1);
		expect(site.rowsByTable!['?other']).toBe(5);
		expect(site.rowsByTable!['t0']).toBe(2);
	});

	it('reports the heaviest tables first with the total of all of them', () => {
		const site = host();
		noteRowsByTable(site, 'a', 1);
		noteRowsByTable(site, 'b', 9);
		const stats = rowsByTableStats(site);
		expect(Object.keys(stats.tables)).toEqual(['b', 'a']);
		expect(stats.total).toBe(10);
	});

	it('names the table a counted SQL write and a counted storage write charge', async () => {
		const seen: [number, string][] = [];
		const sql = countingSql(
			{ exec: (_sql: string, ..._bindings: unknown[]) => ({ rowsWritten: 4 }) },
			() => undefined,
			(rows, table) => seen.push([rows, table])
		);
		sql.exec('INSERT INTO cfw_page (path) VALUES (?)', 'x');
		sql.exec('SELECT 1');
		const storage = countingStorage(
			{
				put: async () => undefined,
				delete: async () => true,
				deleteAll: async () => undefined,
				setAlarm: async () => undefined,
				deleteAlarm: async () => undefined
			},
			() => undefined,
			(rows, table) => seen.push([rows, table])
		);
		await (storage as { setAlarm(when: number): Promise<void> }).setAlarm(1);
		expect(seen).toEqual([
			[4, 'cfw_page'],
			[1, '?storage.setAlarm']
		]);
	});
});

describe('the capsule row counter', () => {
	it('adds nothing on a native store, where the counter is null or absent', () => {
		expect(pendingCapsuleRows(host(null))).toBe(0);
		expect(pendingCapsuleRows({} as AttributionHost)).toBe(0);
		const site = host(null);
		expect(foldCapsuleRows(site)).toBe(0);
		expect(site.rowsSinceFlush).toBeUndefined();
	});

	it('folds only the rows billed since the last fold, into the meter and the table tally', () => {
		let rows = 40;
		const site = { fragment: { stats: () => ({ capsuleRows: rows }) } } as AttributionHost;
		expect(foldCapsuleRows(site)).toBe(40);
		expect(foldCapsuleRows(site)).toBe(0);
		rows = 55;
		expect(pendingCapsuleRows(site)).toBe(15);
		expect(foldCapsuleRows(site)).toBe(15);
		expect(site.rowsSinceFlush).toBe(55);
		expect(site.rowsByTable![CAPSULE_TABLE]).toBe(55);
	});

	it('counts a new store instance whole when its counter restarts below the last reading', () => {
		const site = { capsuleRowsSeen: 500, fragment: { stats: () => ({ capsuleRows: 12 }) } };
		expect(pendingCapsuleRows(site as AttributionHost)).toBe(12);
	});

	it('does not count the same rows twice when a read folds before the flush', () => {
		const site = host(9);
		rowsByTableStats(site);
		expect(site.rowsSinceFlush).toBe(9);
		expect(pendingCapsuleRows(site)).toBe(0);
		expect(foldCapsuleRows(site)).toBe(0);
		expect(site.rowsSinceFlush).toBe(9);
	});
});
