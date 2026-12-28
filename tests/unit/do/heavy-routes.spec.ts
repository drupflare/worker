import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GrowthRefused } from '../../../src/do/growth/cap';
import type { SiteEnv } from '../../../src/env';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject } from '../../helpers/serve-do';

type Rerun = (site: unknown, refusal: unknown, render: () => Promise<unknown>) => Promise<unknown>;
let behavior: Rerun = async () => undefined;
let rerunArgs: { trigger: unknown; path: unknown; untouched: unknown; program?: unknown }[] = [];
vi.mock('../../../src/do/elastic', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../src/do/elastic')>()),
	rerunPagedAfterRefusal: (
		site: unknown,
		refusal: unknown,
		trigger: unknown,
		render: () => Promise<unknown>,
		path: unknown,
		untouched: unknown,
		program: unknown
	) => {
		rerunArgs.push({ trigger, path, untouched, program });
		return behavior(site, refusal, render);
	}
}));

const {
	heavyRefusal,
	heavyRoutesOn,
	inlineSlicesOn,
	isHeavyRoute,
	InlineSlicesStopped,
	renderHeavyPaged,
	runFlatOrPaged,
	runSlicedInline,
	runUpdbUnit
} = await import('../../../src/do/heavy-routes');
const { maxSlicePolls } = await import('../../../src/do/slice-budget');
const { effectBase, effectsSince } = await import('../../../src/do/growth/retry');
const learn = await import('../../../src/do/heavy-routes');
const { KILL_PAGED_MS, loadedWeightsOf } = await import('../../../src/do/growth/weights');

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

describe('runFlatOrPaged', () => {
	const refusal = () => new GrowthRefused(undefined, new Error('cap'), true);
	const plain = env({ ELASTIC_TRIGGER: 'refusal' });
	const unit = { env: plain, serveRetry: { retried: 0 } } as never;

	beforeEach(() => {
		behavior = async () => 'rerun';
		rerunArgs = [];
	});

	it('answers the flat value and re-runs nothing when the flat run succeeds', async () => {
		const render = vi.fn(async () => 'flat');
		await expect(runFlatOrPaged(unit, '/__cron', render)).resolves.toBe('flat');
		expect(rerunArgs).toEqual([]);
	});

	it('re-runs a governor refusal of the flat run on the paged lane, with the path and the program', async () => {
		const render = vi.fn(async () => {
			throw refusal();
		});
		const program = () => 'code';
		await expect(runFlatOrPaged(unit, '/__cron', render, program)).resolves.toBe('rerun');
		expect(render).toHaveBeenCalledTimes(1);
		expect(rerunArgs).toEqual([
			{ trigger: 'refusal', path: '/__cron', untouched: false, program }
		]);
	});

	it('passes a flat error that is not a refusal through, without a re-run', async () => {
		const failure = new Error('boom');
		const render = vi.fn(async () => {
			throw failure;
		});
		await expect(runFlatOrPaged(unit, '/__cron', render)).rejects.toBe(failure);
		expect(rerunArgs).toEqual([]);
	});
});

describe('isHeavyRoute on the admin and media pages', () => {
	it('starts media add form reads on the paged lane, and leaves the module list flat', () => {
		expect(isHeavyRoute(ON, 'HEAD', '/media/add/image?x=1')).toBe(true);
		expect(isHeavyRoute(ON, 'GET', '/admin/modules')).toBe(false);
		expect(isHeavyRoute(ON, 'GET', '/admin/reports/status')).toBe(false);
	});

	it('leaves a media form post flat', () => {
		expect(isHeavyRoute(ON, 'POST', '/media/add/image')).toBe(false);
	});
});

describe('runPagedFirst', () => {
	const paid = env({ KEEL_HEAVY_ROUTES: '1', ELASTIC_TRIGGER: 'refusal' });
	const unit = (environment: SiteEnv) =>
		({ env: environment, serveRetry: { retried: 0 } }) as never;

	beforeEach(() => {
		behavior = async () => 'paged';
		rerunArgs = [];
	});

	it('starts a paid unit paged with no refusal first, under the path it names', async () => {
		const render = vi.fn(async () => 'flat');
		await expect(
			learn.runPagedFirst(unit(paid), '/__firstrun', render, () => 'code')
		).resolves.toBe('paged');
		expect(render).not.toHaveBeenCalled();
		expect(rerunArgs).toEqual([
			expect.objectContaining({ path: '/__firstrun', untouched: true })
		]);
	});
});

describe('inlineSlicesOn', () => {
	it('is on only when KEEL_INLINE_SLICES is 1', () => {
		expect(inlineSlicesOn(undefined)).toBe(false);
		expect(inlineSlicesOn(env({ KEEL_INLINE_SLICES: '0' }))).toBe(false);
		expect(inlineSlicesOn(env({ KEEL_INLINE_SLICES: '1' }))).toBe(true);
	});
});

describe('runSlicedInline', () => {
	const PROGRAM = '<?php echo json_encode(["ok" => true]);';
	const CONFIG = { frames: 800 } as never;

	type Step = {
		fragment: string;
		polls: number;
		pollsFor?: (frames: number) => number;
		cont?: { epoch: number; idle?: number };
		onFinish: (out: string) => void;
	};

	const cutOf = (epoch: number, faults = 5) =>
		({ state: 'cut', report: { faults }, cont: { epoch } }) as never;
	const finished = (step: Step, out: string) => {
		step.onFinish(out);
		return { state: 'finished', report: {} } as never;
	};

	const fake = (vars: Record<string, string> = {}, hasTable = (_name: string) => false) => {
		const statements: string[] = [];
		const site = {
			env: vars,
			contOpen: false,
			storage: { transactionSync: (fn: () => unknown) => fn() },
			settleReply: async (reply: unknown) => reply,
			hasTable,
			sql: { exec: (statement: string) => statements.push(statement) },
			nowMs: () => 0
		};
		return { site: site as never, statements };
	};

	it('answers the reply of a program that finishes in one slice', async () => {
		const { site } = fake();
		const continued = vi.fn(async (_site: unknown, step: Step) =>
			finished(step, '{"ok":true,"n":3}')
		);
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).resolves.toEqual({ ok: true, n: 3 });
		expect(continued).toHaveBeenCalledTimes(1);
	});

	it('sends the program to the first slice only, and each later slice the checkpoint it resumes', async () => {
		const { site } = fake();
		const seen: Step[] = [];
		const continued = vi.fn(async (_site: unknown, step: Step) => {
			seen.push({ ...step });
			if (seen.length <= 3) return cutOf(seen.length);
			return finished(step, '{"ok":true}');
		});
		await runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never });
		expect(seen.map((step) => step.fragment)).toEqual([PROGRAM, '', '', '']);
		expect(seen.map((step) => step.cont?.epoch)).toEqual([undefined, 1, 2, 3]);
	});

	it('keeps every slice under the poll cap, also at a larger frame count', async () => {
		const { site } = fake();
		const seen: Step[] = [];
		const continued = vi.fn(async (_site: unknown, step: Step) => {
			seen.push(step);
			if (seen.length === 1) return cutOf(1);
			return finished(step, '{"ok":true}');
		});
		await runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never });
		const cap = maxSlicePolls(undefined);
		for (const step of seen) {
			expect(step.polls).toBeGreaterThan(0);
			expect(step.polls).toBeLessThanOrEqual(cap);
			expect(step.pollsFor?.(4_096)).toBeLessThanOrEqual(cap);
		}
	});

	it('stops after two cut slices in a row that run no PHP', async () => {
		const { site } = fake();
		const continued = vi.fn(async () => cutOf(1, 0));
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toBeInstanceOf(InlineSlicesStopped);
		expect(continued).toHaveBeenCalledTimes(2);
	});

	it('stops at KEEL_INLINE_MAX_SLICES', async () => {
		const { site } = fake({ KEEL_INLINE_MAX_SLICES: '2' });
		const continued = vi.fn(async () => cutOf(1));
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toMatchObject({ reason: 'slices' });
		expect(continued).toHaveBeenCalledTimes(2);
	});

	it('starts no slice past KEEL_INLINE_MAX_MS', async () => {
		const { site } = fake({ KEEL_INLINE_MAX_MS: '100' });
		let clock = 0;
		const now = () => {
			const at = clock;
			clock += 60;
			return at;
		};
		const continued = vi.fn(async () => cutOf(1));
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never, now })
		).rejects.toMatchObject({ reason: 'time' });
		expect(continued).toHaveBeenCalledTimes(1);
	});

	it('stops when the slice runner cannot cut the program', async () => {
		const { site } = fake();
		const continued = vi.fn(async () => undefined);
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toMatchObject({ reason: 'unsliceable' });
	});

	it('retires the checkpoint tables and restores the open-cut flag when a run cuts and finishes', async () => {
		const { site, statements } = fake({}, (name) => name !== 'cfw_pg_root');
		const continued = vi.fn(async (host: unknown, step: Step) => {
			if (continued.mock.calls.length === 1) {
				(host as { contOpen: boolean }).contOpen = true;
				return cutOf(1);
			}
			return finished(step, '{"ok":true}');
		});
		await runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never });
		expect(statements.some((s) => s.includes('RENAME TO'))).toBe(true);
		expect((site as { contOpen: boolean }).contOpen).toBe(false);
	});

	it('retires the checkpoint tables when a run stops', async () => {
		const { site, statements } = fake({}, (name) => name !== 'cfw_pg_root');
		const continued = vi.fn(async () => cutOf(1, 0));
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toBeInstanceOf(InlineSlicesStopped);
		expect(statements.some((s) => s.includes('RENAME TO'))).toBe(true);
	});

	it('holds the slice lease through every slice and releases it when the run ends', async () => {
		const { site } = fake();
		const held: boolean[] = [];
		const continued = vi.fn(async (host: unknown, step: Step) => {
			held.push((host as { sliceLease?: unknown }).sliceLease !== undefined);
			return held.length < 3 ? cutOf(held.length) : finished(step, '{"ok":true}');
		});
		await runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never });
		expect(held).toEqual([true, true, true]);
		expect((site as { sliceLease?: unknown }).sliceLease).toBeUndefined();
	});

	it('releases the lease when a slice throws', async () => {
		const { site } = fake();
		const continued = vi.fn(async () => {
			throw new Error('the interpreter exited');
		});
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toThrow('exited');
		expect((site as { sliceLease?: unknown }).sliceLease).toBeUndefined();
	});

	it('stops without running a slice while another invocation holds the lease', async () => {
		const { site } = fake();
		(site as { sliceLease?: unknown }).sliceLease = { id: 1, since: Date.now(), bound: false };
		const continued = vi.fn(async (_host: unknown, step: Step) =>
			finished(step, '{"ok":true}')
		);
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toMatchObject({ reason: 'busy' });
		expect(continued).not.toHaveBeenCalled();
		expect((site as { sliceLease?: { id: number } }).sliceLease?.id).toBe(1);
	});

	it('keeps the effects ledger known across the boot of each slice', async () => {
		const { site } = fake();
		const host = site as unknown as {
			crossings: { total: number; byName: Record<string, number> };
			bootCount: number;
			effectBase?: unknown;
		};
		const boot = (): void => {
			host.crossings = { total: 0, byName: {} };
			host.bootCount += 1;
		};
		host.bootCount = 0;
		let slice = 0;
		const continued = vi.fn(async (_host: unknown, step: Step) => {
			boot();
			slice += 1;
			if (slice === 1) host.effectBase = effectBase(host as never);
			if (slice === 3) throw new Error('the interpreter exited');
			return slice < 3 ? cutOf(slice) : finished(step, '{"ok":true}');
		});
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toThrow('exited');
		expect(effectsSince(host as never, host.effectBase as never)).toBe('none');
	});

	it('reads some when an earlier slice made an outbound call', async () => {
		const { site } = fake();
		const host = site as unknown as {
			crossings: { total: number; byName: Record<string, number> };
			bootCount: number;
			effectBase?: unknown;
		};
		host.bootCount = 0;
		let slice = 0;
		const continued = vi.fn(async () => {
			host.crossings = { total: 0, byName: {} };
			host.bootCount += 1;
			slice += 1;
			if (slice === 1) host.effectBase = effectBase(host as never);
			if (slice === 1) host.crossings.byName['cfwFetch'] = 1;
			if (slice === 3) throw new Error('the interpreter exited');
			return cutOf(slice);
		});
		await expect(
			runSlicedInline(site, PROGRAM, CONFIG, { continued: continued as never })
		).rejects.toThrow('exited');
		expect(effectsSince(host as never, host.effectBase as never)).toBe('some');
	});
});

describe('the program reaches the paged re-run', () => {
	const PROGRAM = '<?php echo "x";';

	beforeEach(() => {
		behavior = async () => 'paged';
		rerunArgs = [];
	});

	it('passes renderHeavyPaged its program thunk', async () => {
		const site = { env: env({ ELASTIC_TRIGGER: 'refusal' }) } as never;
		await renderHeavyPaged(
			site,
			PERFORMANCE,
			async () => 'flat',
			undefined,
			() => PROGRAM
		);
		expect(rerunArgs.at(-1)?.program).toBeTypeOf('function');
	});

	it('passes runUpdbUnit its program thunk to the paged re-run', async () => {
		const heavy = env({ KEEL_HEAVY_ROUTES: '1', ELASTIC_TRIGGER: 'refusal' });
		const unit = { env: heavy, serveRetry: { retried: 0 } } as never;
		await runUpdbUnit(
			unit,
			async () => 'flat',
			() => PROGRAM
		);
		expect((rerunArgs.at(-1)?.program as () => string)()).toBe(PROGRAM);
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

	it('keeps a refused POST from sending reads of the same page to the paged lane', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV);
			const refused = new GrowthRefused({ toBytes: 80 * MIB } as never, undefined, true);
			learn.learnRefusal(site, '/form', refused, 'POST');
			expect(learn.learnedHeavy(site, '/form', 'POST')).toBe(true);
			expect(learn.learnedHeavy(site, '/form', 'GET')).toBe(false);
			// a page too big to render is too big to submit
			learn.learnRefusal(site, '/page', refused, 'GET');
			expect(learn.learnedHeavy(site, '/page', 'POST')).toBe(true);
		}));

	it('sends every route of a site the platform killed to the paged lane, reads included', () =>
		inObject(freshSite(), async (object) => {
			const site = siteOf(object, ON_ENV);
			expect(learn.learnedHeavy(site, '/small')).toBe(false);
			learn.notePlatformKill(site);
			// a later instance reads it from the table
			const next = siteOf(object, ON_ENV);
			expect(learn.platformKilled(next)).toBe(true);
			expect(learn.learnedHeavy(next, '/small')).toBe(true);
			expect(learn.learnedHeavy(next, '/form', 'POST')).toBe(true);
			expect(
				learn.platformKilled(siteOf(object, { ...ON_ENV, KEEL_HEAVY_ROUTES: '0' }))
			).toBe(false);
		}));

	it('tries the flat interpreter again after a kill, waiting longer after each one', () =>
		inObject(freshSite(), async (object) => {
			const site = object as unknown as SitePhpDurableObject;
			const table = loadedWeightsOf(site);
			table.noteKill('killed', 0);
			// reported again while still paged: the same episode, so the window does not grow
			table.noteKill('killed', 1);
			expect(table.killed('killed', KILL_PAGED_MS - 1)).toBe(true);
			expect(table.killed('killed', KILL_PAGED_MS)).toBe(false);
			table.noteKill('killed', KILL_PAGED_MS);
			expect(table.killed('killed', KILL_PAGED_MS * 3 - 1)).toBe(true);
			expect(table.killed('killed', KILL_PAGED_MS * 3)).toBe(false);
		}));

	it('records the kill the front worker reports to the next instance', () =>
		inObject(freshSite(), async (object) => {
			const site = object as unknown as SitePhpDurableObject;
			const res = await site.fetch(new Request('https://do.local/__killed'));
			expect(res.status).toBe(204);
			expect(loadedWeightsOf(site).rows.get('killed')?.escalated).toBe(true);
		}));

	const flagged = (site: SitePhpDurableObject) =>
		loadedWeightsOf(site).rows.get('killed')?.escalated === true;
	const firing = (retryCount: number, scheduledTime = Date.now()) => ({
		isRetry: retryCount > 0,
		retryCount,
		scheduledTime
	});

	it('flags a site whose alarm the platform killed, which only the retry can say', () =>
		inObject(freshSite(), async (object) => {
			const site = object as unknown as SitePhpDurableObject;
			await site.alarm(firing(0));
			expect(flagged(site)).toBe(false);
			await site.alarm(firing(1));
			expect(flagged(site)).toBe(true);
		}));

	it('does not take a retry after a deploy for a kill', () =>
		inObject(freshSite(), async (object) => {
			const site = object as unknown as SitePhpDurableObject;
			const holder = site as unknown as { env: object };
			holder.env = {
				...holder.env,
				CF_VERSION_METADATA: { id: 'v2', timestamp: new Date().toISOString() }
			};
			await site.alarm(firing(1, Date.now() - 60_000));
			expect(flagged(site)).toBe(false);
		}));

	it('does not take a retry after a thrown alarm for a kill', () =>
		inObject(freshSite(), async (object) => {
			const site = object as unknown as SitePhpDurableObject;
			const spy = vi.spyOn(site, 'backgroundHold').mockImplementation(() => {
				throw new Error('boom');
			});
			await expect(site.alarm(firing(0))).rejects.toThrow('boom');
			spy.mockRestore();
			await site.alarm(firing(1));
			expect(flagged(site)).toBe(false);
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
