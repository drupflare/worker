import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/do/keel-trace', () => ({ keelTrace: () => undefined }));
vi.mock('../../../src/do/isolate', async (original) => ({
	...(await original<typeof import('../../../src/do/isolate')>()),
	INTERPRETER_IDENTITY: 'pin-a'
}));
const ledger = await import('../../../src/do/route-ledger');
const { GrowthRefused } = await import('../../../src/do/growth/cap');
const { LEDGER_TTL_MS } = ledger;

function fakeSite(now = 1_000) {
	const db = new DatabaseSync(':memory:');
	const meta = new Map<string, string>();
	const site = {
		db,
		clock: now,
		contOpen: undefined as boolean | undefined,
		nowMs: () => site.clock,
		metaGet: (k: string) => meta.get(k) ?? null,
		metaSet: (k: string, v: string) => void meta.set(k, v),
		hasTable: (t: string) =>
			db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").all(t)
				.length > 0,
		sql: {
			exec(q: string, ...b: unknown[]) {
				const st = db.prepare(q);
				if (/^\s*SELECT/i.test(q)) return { toArray: () => st.all(...(b as never[])) };
				st.run(...(b as never[]));
				return { toArray: () => [] };
			}
		}
	};
	return site;
}

const refusal = (toBytes: number) =>
	new GrowthRefused({ fromBytes: toBytes - 1, toBytes, capBytes: toBytes - 2 }, new Error('x'));

/** N7 and N8: a refused route stays paged, a dead flat render is ledgered, a live one is not */
describe('the route ledger', () => {
	it('records a refusal with its peak and reads it back until the ttl ends', () => {
		const site = fakeSite();
		expect(ledger.routeLedger(site as never, '/user/login')).toBeUndefined();
		ledger.noteRouteRefused(site as never, '/user/login', refusal(109_182_976));
		expect(ledger.routeLedger(site as never, '/user/login')).toMatchObject({
			peak: 109_182_976,
			count: 1
		});
		site.clock += LEDGER_TTL_MS + 1;
		expect(ledger.routeLedger(site as never, '/user/login')).toBeUndefined();
	});

	it('drops an entry written under another interpreter pin', () => {
		const site = fakeSite();
		ledger.noteRouteRefused(site as never, '/', refusal(1));
		site.db.prepare("UPDATE cfw_route_ledger SET pin = 'pin-b'").run();
		expect(ledger.routeLedger(site as never, '/')).toBeUndefined();
		expect(site.db.prepare('SELECT COUNT(*) AS c FROM cfw_route_ledger').get()).toEqual({
			c: 0
		});
	});

	it('counts a second refusal of the path and keeps the larger peak', () => {
		const site = fakeSite();
		ledger.noteRouteRefused(site as never, '/', refusal(200));
		ledger.noteRouteRefused(site as never, '/', refusal(100));
		expect(ledger.routeLedger(site as never, '/')).toMatchObject({ peak: 200, count: 2 });
	});
});

describe('the ledger stand-in', () => {
	it('is a rolled-back refusal that ran nothing, so the paged re-run does not name it not-rolled-back', () => {
		const stand = ledger.ledgerRefusal('/user/login', undefined);
		expect(stand.standIn).toBe(true);
		expect(stand.rolledBack).toBe(true);
		expect(stand.refusal).toBeUndefined();
	});
});

describe('the flat render marker', () => {
	it('is not dead while this instance holds it, and clears when this instance finishes', () => {
		const site = fakeSite();
		ledger.markFlatRender(site as never, '/node/1');
		expect(ledger.deadFlatRender(site as never)).toBeUndefined();
		ledger.clearFlatRender(site as never);
		expect(site.metaGet(ledger.FLAT_RENDER_KEY)).toBe('');
	});

	it('is dead when another instance left it, and names the path', () => {
		const site = fakeSite();
		site.metaSet(ledger.FLAT_RENDER_KEY, `${'0'.repeat(36)}/node/9`);
		expect(ledger.deadFlatRender(site as never)).toBe('/node/9');
		ledger.noteKilledRender(site as never, '/node/9');
		expect(ledger.routeLedger(site as never, '/node/9')).toMatchObject({ peak: 0, count: 1 });
		expect(ledger.deadFlatRender(site as never)).toBeUndefined();
	});

	it('sends the next request for the killed path to the job, and the cooldown ends before the ledger does', () => {
		const site = fakeSite();
		site.metaSet(ledger.FLAT_RENDER_KEY, `${'0'.repeat(36)}/admin/modules`);
		ledger.noteKilledRender(site as never, ledger.deadFlatRender(site as never)!);
		expect(ledger.routeLedger(site as never, '/admin/modules')).toBeDefined();
		expect(ledger.pagedWorkLive(site as never)).toBe(true);
		site.clock += ledger.FLAT_COOLDOWN_MS + 1;
		expect(ledger.pagedWorkLive(site as never)).toBe(false);
		expect(ledger.routeLedger(site as never, '/admin/modules')).toBeDefined();
	});

	it('does not clear a marker another instance left', () => {
		const site = fakeSite();
		const foreign = `${'0'.repeat(36)}/node/9`;
		site.metaSet(ledger.FLAT_RENDER_KEY, foreign);
		ledger.clearFlatRender(site as never);
		expect(site.metaGet(ledger.FLAT_RENDER_KEY)).toBe(foreign);
	});
});

describe('paged work that blocks a flat boot', () => {
	it('is live for an open cut, a paged job or a paged continuation, and not for a flat job', () => {
		const site = fakeSite();
		expect(ledger.pagedWorkLive(site as never)).toBe(false);
		site.metaSet('step_job', JSON.stringify({ name: 'm', next: 0 }));
		expect(ledger.pagedWorkLive(site as never)).toBe(false);
		site.metaSet('step_job', JSON.stringify({ name: 'm', next: 0, paged: 0 }));
		expect(ledger.pagedWorkLive(site as never)).toBe(true);
		site.metaSet(
			'step_job',
			JSON.stringify({ name: 'm', next: 0, cont: { paged: { frames: 800 } } })
		);
		expect(ledger.pagedWorkLive(site as never)).toBe(true);
		site.metaSet('step_job', '');
		site.contOpen = true;
		expect(ledger.pagedWorkLive(site as never)).toBe(true);
	});
});
