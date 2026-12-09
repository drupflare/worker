import { describe, expect, it } from 'vitest';
import { freshSite, inObject, tick, type ServeDo } from '../helpers/serve-do';

/**
 * The daily rows meter under packed mode.
 *
 * A packed statement reports `rowsWritten` 0 to the caller and bills at the flush, when the store
 * writes its BLOB pages through the native engine. Two counts see that native write: the worker's
 * `dailyRows()`, which `countingSql()` charges from each write cursor, and durabledb's
 * `site.rowsWritten`, which adds the same cursor's `rowsWritten` for every native statement and
 * the store's flush statements. Both read the platform's own cursor, so the physical count here is
 * durabledb's counter; the spec asserts the worker's delta equals it, which catches a flush the
 * wrapper misses or counts twice. It cannot see Cloudflare's billing directly, and says so.
 */

type Counters = {
	rowsWritten?: number;
	execTxn: (req: { statements: { sql: string; params?: unknown[] }[] }) => { ok: boolean };
};

const INSERTS = 5;
const BATCH = 10;

describe('the daily rows meter under packed mode', () => {
	it('charges a flush in separate turns the rows the native engine wrote', async () => {
		await inObject(freshSite(), async (object: ServeDo) => {
			const site = object as ServeDo & Counters;
			site.execSql('CREATE TABLE meter_turns (id INTEGER PRIMARY KEY, v TEXT)');
			await tick();
			const meter0 = site.dailyRows();
			const physical0 = site.rowsWritten ?? 0;
			for (let i = 1; i <= INSERTS; i++) {
				site.execSql('INSERT INTO meter_turns (id, v) VALUES (?, ?)', [i, `row ${i}`]);
				await tick();
			}
			await tick();
			const meter = site.dailyRows() - meter0;
			const physical = (site.rowsWritten ?? 0) - physical0;
			expect(physical).toBeGreaterThan(0);
			expect(meter, `meter ${meter} physical ${physical}`).toBe(physical);
		});
	});

	it('charges one transaction of packed writes the rows the native engine wrote', async () => {
		await inObject(freshSite(), async (object: ServeDo) => {
			const site = object as ServeDo & Counters;
			site.execSql('CREATE TABLE meter_batch (id INTEGER PRIMARY KEY, v TEXT)');
			await tick();
			const meter0 = site.dailyRows();
			const physical0 = site.rowsWritten ?? 0;
			const result = site.execTxn({
				statements: Array.from({ length: BATCH }, (_, i) => ({
					sql: 'INSERT INTO meter_batch (id, v) VALUES (?, ?)',
					params: [i + 1, `row ${i + 1}`]
				}))
			});
			expect(result.ok).toBe(true);
			await tick();
			const meter = site.dailyRows() - meter0;
			const physical = (site.rowsWritten ?? 0) - physical0;
			expect(physical).toBeGreaterThan(0);
			expect(meter, `meter ${meter} physical ${physical}`).toBe(physical);
		});
	});
});
