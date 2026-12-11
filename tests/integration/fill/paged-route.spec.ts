import { describe, expect, it } from 'vitest';
import { fillOne } from '../../../src/do/fill';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { FLAT_RENDER_KEY, noteRouteRefused, pagedWorkLive } from '../../../src/do/route-ledger';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject, pageFor, stubRender, type ServeDo } from '../../helpers/serve-do';

const PATH = '/user/login';
const KEYS = ['KEEL_RENDER_JOB', 'CONTINUATION', 'ELASTIC_FRAMES', 'CMS'];

/** one fill of `PATH` on a fresh object with the render job on; reports the flat renders it ran */
async function fill(setup?: (host: SitePhpDurableObject) => void) {
	return inObject(freshSite(), async (site: ServeDo) => {
		const target = site.env as unknown as Record<string, string | undefined>;
		for (const k of KEYS) delete target[k];
		Object.assign(target, { KEEL_RENDER_JOB: '1', ELASTIC_FRAMES: '1024' });
		const host = site as unknown as SitePhpDurableObject;
		const calls = stubRender(site, (call) => pageFor(call.path));
		const markers: string[] = [];
		const set = host.metaSet.bind(host);
		host.metaSet = (key: string, value: unknown) => {
			if (key === FLAT_RENDER_KEY) markers.push(String(value));
			set(key, value);
		};
		setup?.(host);
		const live = pagedWorkLive(host);
		let outcome = 'returned';
		try {
			await fillOne(host, PATH);
		} catch (e) {
			outcome = (e as Error).name;
		}
		return { flatRenders: calls.length, markers, outcome, live };
	});
}

/** N19, gates E2 and E3: the fill path keeps a refused route off the flat interpreter */
describe('a refused route on the fill path', () => {
	it('control: a route with no ledger entry and no paged work renders flat, under its marker', async () => {
		const run = await fill();
		expect(run.live).toBe(false);
		expect(run.flatRenders).toBe(1);
		expect(run.markers.length).toBe(2);
		expect(run.markers[1]).toBe('');
	});

	it('E2: a ledgered route starts no flat render and never sets the flat marker', async () => {
		const run = await fill((host) =>
			noteRouteRefused(host, PATH, new GrowthRefused(undefined, new Error('refused')))
		);
		expect(run.flatRenders).toBe(0);
		expect(run.markers).toEqual([]);
	});

	it('E3: while paged work is live, a route with no ledger entry starts no flat render', async () => {
		const run = await fill((host) => {
			(host as unknown as { contOpen?: boolean }).contOpen = true;
		});
		expect(run.live).toBe(true);
		expect(run.flatRenders).toBe(0);
		expect(run.markers).toEqual([]);
	});
});
