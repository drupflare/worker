import { describe, expect, it } from 'vitest';
import { dbconsole } from '../../../src/do/routes/lifecycle';
import type { SitePhpDurableObject } from '../../../src/site-do';

/** the read-only guard when a store reports rowsWritten 0 for a write, as a packed store does */
function fakeSite(opts: { rowsWritten: number; bump: number }) {
	let changes = 0;
	const sql = {
		exec(q: string) {
			if (/total_changes/i.test(q)) return { toArray: () => [{ n: changes }] };
			changes += opts.bump;
			return {
				columnNames: ['x'],
				raw: () => [[1]],
				rowsWritten: opts.rowsWritten
			};
		}
	};
	return {
		speculating: false,
		ensureServeTables() {},
		storage: { transactionSync: <T>(fn: () => T) => fn() },
		sql
	} as unknown as SitePhpDurableObject;
}

const call = async (site: SitePhpDurableObject) => {
	const res = await dbconsole(
		site,
		new Request('https://cfw.local/db-console', {
			method: 'POST',
			body: JSON.stringify({ v: 1, sql: 'SELECT 1', params: [], limit: 10, timeoutMs: 1000 })
		}),
		new URL('https://cfw.local/db-console')
	);
	return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe('the console read-only guard', () => {
	it('answers a read that changed nothing', async () => {
		expect((await call(fakeSite({ rowsWritten: 0, bump: 0 }))).status).toBe(200);
	});

	it('refuses a statement the cursor says wrote a row', async () => {
		const out = await call(fakeSite({ rowsWritten: 1, bump: 0 }));
		expect(out.status).toBe(422);
		expect(out.body['code']).toBe('not_read_only');
	});

	it('refuses a write the cursor does not count, by the change counter', async () => {
		const out = await call(fakeSite({ rowsWritten: 0, bump: 1 }));
		expect(out.status).toBe(422);
		expect(out.body['code']).toBe('not_read_only');
	});
});
