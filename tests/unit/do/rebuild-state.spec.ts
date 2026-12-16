import { describe, expect, it } from 'vitest';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import { REBUILD_JOB, REBUILD_STEP } from '../../../src/do/rebuild';
import { isGatedRoute } from '../../../src/do/route-gates';
import { ROUTES } from '../../../src/do/routes/index';
import { rebuildState } from '../../../src/do/routes/rebuild-state';
import { routeTable } from '../../../src/site';
import type { SitePhpDurableObject } from '../../../src/site-do';

const job = { name: REBUILD_JOB, plan: [REBUILD_STEP], next: 0, startedAt: 1 };

/**
 * A site whose only working read is `cfw_meta`. Every other member records its use and throws, so a
 * poll that reaches the park probe, a table scan or the full stats fails in the spec.
 */
function siteWith(meta: Record<string, string>, touched: string[]): SitePhpDurableObject {
	const refuse = (what: string) => () => {
		touched.push(what);
		throw new Error(`${what} is not part of the rebuild poll`);
	};
	return {
		metaGet: (key: string) => {
			touched.push(`metaGet:${key}`);
			return meta[key] ?? null;
		},
		parkState: refuse('parkState'),
		runJson: refuse('runJson'),
		serveStatsSync: refuse('serveStatsSync'),
		sql: { exec: refuse('sql.exec') }
	} as unknown as SitePhpDurableObject;
}

describe('the rebuild poll route', () => {
	it('answers the stored job and reads nothing but its cfw_meta row', async () => {
		const touched: string[] = [];
		const res = await rebuildState(siteWith({ [STEP_JOB_KEY]: JSON.stringify(job) }, touched));
		expect(await res.json()).toEqual({ rebuild: { job } });
		expect(touched).toEqual([`metaGet:${STEP_JOB_KEY}`]);
	});

	it('answers a null job when no rebuild is stored', async () => {
		const touched: string[] = [];
		const res = await rebuildState(siteWith({}, touched));
		expect(await res.json()).toEqual({ rebuild: { job: null } });
		expect(touched).toEqual([`metaGet:${STEP_JOB_KEY}`]);
	});

	it('is the object route the front forwards to, and it answers under a lease', () => {
		expect(ROUTES['/__rebuild-state']).toBe(rebuildState);
		expect(routeTable().doRoute['/rebuild-state']).toBe('/__rebuild-state');
		expect(isGatedRoute('/__rebuild-state')).toBe(false);
	});
});
