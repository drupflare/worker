import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GrowthRefused } from '../../../src/do/growth/cap';
import type { SiteEnv } from '../../../src/env';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject } from '../../helpers/serve-do';

type Rerun = (site: unknown, refusal: unknown, render: () => Promise<unknown>) => Promise<unknown>;
let behavior: Rerun = async () => undefined;
let rerunArgs: { trigger: unknown; path: unknown; untouched: unknown }[] = [];
vi.mock('../../../src/do/elastic', () => ({
	rerunPagedAfterRefusal: (
		site: unknown,
		refusal: unknown,
		trigger: unknown,
		render: () => Promise<unknown>,
		path: unknown,
		untouched: unknown
	) => {
		rerunArgs.push({ trigger, path, untouched });
		return behavior(site, refusal, render);
	}
}));

const { heavyRefusal, heavyRoutesOn, isHeavyRoute, renderHeavyPaged, runUpdbUnit } =
	await import('../../../src/do/heavy-routes');
const learn = await import('../../../src/do/heavy-routes');
const { loadedWeightsOf } = await import('../../../src/do/growth/weights');

const MIB = 1_048_576;

const env = (vars: Record<string, string>) => vars as unknown as SiteEnv;
const ON = env({ KEEL_HEAVY_ROUTES: '1' });
const PERFORMANCE = '/admin/config/development/performance';

describe('isHeavyRoute', () => {
	it('is off unless KEEL_HEAVY_ROUTES is 1', () => {
		expect(heavyRoutesOn(undefined)).toBe(false);
		expect(heavyRoutesOn(env({ KEEL_HEAVY_ROUTES: '0' }))).toBe(false);
		expect(isHeavyRoute(env({}), 'POST', PERFORMANCE)).toBe(false);
	});

	it('takes the cache clear post on the performance page, with or without a query', () => {
		expect(isHeavyRoute(ON, 'POST', PERFORMANCE)).toBe(true);
		expect(isHeavyRoute(ON, 'post', `${PERFORMANCE}?destination=/admin`)).toBe(true);
	});

	it('takes the cron run post on the cron page', () => {
		expect(isHeavyRoute(ON, 'POST', '/admin/config/system/cron')).toBe(true);
		expect(isHeavyRoute(ON, 'GET', '/admin/config/system/cron')).toBe(false);
	});

	it('leaves a read of that page and every other route alone', () => {
		expect(isHeavyRoute(ON, 'GET', PERFORMANCE)).toBe(false);
		expect(isHeavyRoute(ON, 'POST', '/user/login')).toBe(false);
		expect(isHeavyRoute(ON, 'GET', '/')).toBe(false);
	});

	it('takes the paths KEEL_HEAVY_PATHS adds, for any method', () => {
		const added = env({ KEEL_HEAVY_ROUTES: '1', KEEL_HEAVY_PATHS: ' /a/big , /b ' });
		expect(isHeavyRoute(added, 'GET', '/a/big')).toBe(true);
		expect(isHeavyRoute(added, 'POST', '/b?x=1')).toBe(true);
		expect(isHeavyRoute(added, 'GET', '/c')).toBe(false);
	});
});

describe('heavyRefusal', () => {
	it('stands in for a rolled-back refusal, so the paged lane accepts it', () => {
		const refusal = heavyRefusal(PERFORMANCE);
		expect(refusal.rolledBack).toBe(true);
		expect(refusal.refusal).toBeUndefined();
		expect(refusal.standIn).toBe(true);
	});
});

describe('renderHeavyPaged', () => {
	type Tally = { retried: number };
	const site = (tally?: Tally) => ({
		env: env({ ELASTIC_TRIGGER: 'refusal' }),
		serveRetry: tally
	});

	beforeEach(() => {
		behavior = async () => undefined;
		rerunArgs = [];
	});

	it('answers what the paged run answers', async () => {
		behavior = async () => 'paged';
		const render = vi.fn(async () => 'flat');
		await expect(renderHeavyPaged(site() as never, PERFORMANCE, render)).resolves.toBe('paged');
		expect(render).not.toHaveBeenCalled();
	});

	it('runs flat when the paged lane declines before it runs PHP', async () => {
		behavior = async (_site, refusal) => {
			throw refusal;
		};
		const render = vi.fn(async () => 'flat');
		await expect(
			renderHeavyPaged(site({ retried: 0 }) as never, PERFORMANCE, render)
		).resolves.toBe('flat');
		expect(render).toHaveBeenCalledTimes(1);
	});

	it('answers the refusal, and does not repeat the route flat, after a paged run that started', async () => {
		const tally = { retried: 0 };
		behavior = async (_site, refusal) => {
			tally.retried += 1;
			throw refusal;
		};
		const render = vi.fn(async () => 'flat');
		await expect(
			renderHeavyPaged(site(tally) as never, PERFORMANCE, render)
		).rejects.toMatchObject({ name: 'GrowthRefused' });
		expect(render).not.toHaveBeenCalled();
	});

	it('passes any other error through', async () => {
		const failure = new Error('boom');
		behavior = async () => {
			throw failure;
		};
		const render = vi.fn(async () => 'flat');
		await expect(renderHeavyPaged(site() as never, PERFORMANCE, render)).rejects.toBe(failure);
		expect(render).not.toHaveBeenCalled();
	});
});

describe('runUpdbUnit', () => {
	const flatRefusal = () => new GrowthRefused(undefined, new Error('cap'), true);
	const heavy = env({ KEEL_HEAVY_ROUTES: '1', ELASTIC_TRIGGER: 'refusal' });
	const plain = env({ ELASTIC_TRIGGER: 'refusal' });
	const unit = (environment: SiteEnv) =>
		({ env: environment, serveRetry: { retried: 0 } }) as never;

	beforeEach(() => {
		behavior = async () => undefined;
		rerunArgs = [];
	});

	it('runs paged first when heavy routes are on, and answers what the paged run answers', async () => {
		behavior = async () => 'paged';
		const render = vi.fn(async () => 'flat');
		await expect(runUpdbUnit(unit(heavy), render)).resolves.toBe('paged');
		expect(render).not.toHaveBeenCalled();
	});

	it('stays flat with heavy routes on and the trigger off', async () => {
		const off = env({ KEEL_HEAVY_ROUTES: '1', ELASTIC_TRIGGER: 'off' });
		const render = vi.fn(async () => 'flat');
		await expect(runUpdbUnit(unit(off), render)).resolves.toBe('flat');
		expect(rerunArgs).toEqual([]);
	});

	it('re-runs a flat unit the governor refuses paged, and says its flat run may have written', async () => {
		behavior = async () => 'rerun';
		const render = vi.fn(async () => {
			throw flatRefusal();
		});
		await expect(runUpdbUnit(unit(plain), render)).resolves.toBe('rerun');
		expect(render).toHaveBeenCalledTimes(1);
		expect(rerunArgs).toEqual([{ trigger: 'refusal', path: '/updb', untouched: false }]);
	});

	it('runs flat after a paged decline, and re-runs a refusal of that flat run with its writes counted', async () => {
		behavior = async (_site, refusal) => {
			if (rerunArgs.length === 1) throw refusal;
			return 'rerun';
		};
		const render = vi.fn(async () => {
			throw flatRefusal();
		});
		await expect(runUpdbUnit(unit(heavy), render)).resolves.toBe('rerun');
		expect(render).toHaveBeenCalledTimes(1);
		expect(rerunArgs.map((a) => a.untouched)).toEqual([true, false]);
	});

	it('passes a flat error that is not a refusal through, without a re-run', async () => {
		const failure = new Error('boom');
		const render = vi.fn(async () => {
			throw failure;
		});
		await expect(runUpdbUnit(unit(plain), render)).rejects.toBe(failure);
		expect(rerunArgs).toEqual([]);
	});
});

describe('learned heavy routes', () => {
	const ON_ENV = { KEEL_HEAVY_ROUTES: '1', ELASTIC_TRIGGER: 'refusal', ARENA_PLANNER: '1' };
	const siteOf = (object: unknown, vars: Record<string, string>, growthCap?: number) =>
		({
			env: vars,
			sql: (object as SitePhpDurableObject).sql,
			growthCap
		}) as unknown as SitePhpDurableObject;
	const inFlight = (object: unknown) =>
		(object as SitePhpDurableObject).sql
			.exec("SELECT class FROM cfw_weight WHERE class LIKE 'run:%'")
			.toArray().length;

	it('sends a route the weight table marks escalated to the paged lane', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV);
			loadedWeightsOf(site).note('/big', 90, true);
			expect(learn.learnedHeavy(site, '/big')).toBe(true);
			expect(learn.learnedHeavy(site, '/big?x=1')).toBe(true);
			expect(learn.learnedHeavy(site, '/small')).toBe(false);
		}));

	it('is off under KEEL_HEAVY_ROUTES=0 or ELASTIC_TRIGGER=off', () =>
		inObject(freshSite(), async (object) => {
			loadedWeightsOf(siteOf(object, ON_ENV)).note('/big', 90, true);
			const check = (vars: Record<string, string>) =>
				learn.learnedHeavy(siteOf(object, vars), '/big');
			expect(check({ ...ON_ENV, KEEL_HEAVY_ROUTES: '0' })).toBe(false);
			expect(check({ ...ON_ENV, ELASTIC_TRIGGER: 'off' })).toBe(false);
		}));

	it('files a route that refused on its flat run as escalated, and only with the planner on', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV);
			learn.learnRefusal(
				site,
				'/user/login?x=1',
				new GrowthRefused({ toBytes: 80 * MIB } as never, undefined, false)
			);
			expect(loadedWeightsOf(site).rows.get('/user/login')).toEqual({
				peakMib: 80,
				escalated: true
			});
			const off = siteOf(object, { ...ON_ENV, ARENA_PLANNER: '0' });
			learn.learnRefusal(off, '/other', new GrowthRefused(undefined, undefined, true));
			expect(loadedWeightsOf(off).rows.has('/other')).toBe(false);
		}));

	it('marks a flat run of a class near the cap until it finishes, and clears it on a throw', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV, 100 * MIB);
			loadedWeightsOf(site).note('/big', 90);
			let during = -1;
			await learn.markedFlatRun(site, '/big?x=1', async () => {
				during = inFlight(object);
				return 'ok';
			});
			expect(during).toBe(1);
			expect(inFlight(object)).toBe(0);
			await expect(
				learn.markedFlatRun(site, '/big', async () => {
					throw new Error('boom');
				})
			).rejects.toThrow('boom');
			expect(inFlight(object)).toBe(0);
		}));

	it('writes no marker for a class under 75% of the cap', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV, 100 * MIB);
			loadedWeightsOf(site).note('/small', 40);
			let during = -1;
			await learn.markedFlatRun(site, '/small', async () => {
				during = inFlight(object);
			});
			expect(during).toBe(0);
		}));
});
