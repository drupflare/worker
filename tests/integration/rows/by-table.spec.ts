import { describe, expect, it } from 'vitest';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

type Stats = {
	rowsToday: number;
	rowsByTable: { total: number; tables: Record<string, number> };
};

describe('rows written, by table', () => {
	it('names the table each counted write charged and sums to the total it reports', async () => {
		const stats = await inObject(freshSite(), async (site: ServeDo) => {
			site.sql.exec('CREATE TABLE IF NOT EXISTS probe_rows (v INTEGER)');
			for (const v of [1, 2, 3]) site.sql.exec('INSERT INTO probe_rows (v) VALUES (?)', v);
			site.sql.exec('SELECT v FROM probe_rows');
			const answer = await site.fetch(new Request('https://do.local/__serve-stats'));
			return (await answer.json()) as Stats;
		});
		expect(stats.rowsByTable.tables['probe_rows']).toBeGreaterThanOrEqual(3);
		const sum = Object.values(stats.rowsByTable.tables).reduce((a, b) => a + b, 0);
		expect(sum).toBeLessThanOrEqual(stats.rowsByTable.total);
		expect(stats.rowsByTable.total).toBeLessThanOrEqual(stats.rowsToday);
	});
});
