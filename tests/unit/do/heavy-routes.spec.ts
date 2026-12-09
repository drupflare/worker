import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiteEnv } from '../../../src/env';

type Rerun = (site: unknown, refusal: unknown) => Promise<unknown>;
let behavior: Rerun = async () => undefined;
vi.mock('../../../src/do/elastic', () => ({
	rerunPagedAfterRefusal: (site: unknown, refusal: unknown) => behavior(site, refusal)
}));

const { heavyRefusal, heavyRoutesOn, isHeavyRoute, renderHeavyPaged } =
	await import('../../../src/do/heavy-routes');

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
