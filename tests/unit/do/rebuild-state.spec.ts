import { describe, expect, it } from 'vitest';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import {
	CLAIM_STEP,
	holdForRebuild,
	REBUILD_JOB,
	REBUILD_STEP,
	renderHeld
} from '../../../src/do/rebuild';
import { RENDER_JOB_NAME } from '../../../src/do/render-job';
import { isGatedRoute } from '../../../src/do/route-gates';
import { ROUTES } from '../../../src/do/routes/index';
import { rebuildState } from '../../../src/do/routes/rebuild-state';
import { DRIVER_DIGEST } from '../../../src/ops/driver-digest';
import { DRIVER_DIGEST_KEY } from '../../../src/ops/reconcile';
import { FIRST_RUN_KEY } from '../../../src/ops/setup-page';
import { routeTable } from '../../../src/site';
import type { SitePhpDurableObject } from '../../../src/site-do';

const job = { name: REBUILD_JOB, plan: [REBUILD_STEP], next: 0, startedAt: 1 };

/**
 * A site whose only working reads are `cfw_meta` and the container row count. Every other member
 * records its use and throws, so a poll that reaches the park probe, a table scan or the full stats
 * fails in the spec. `stored` says whether a compiled container row exists.
 */
function siteWith(
	meta: Record<string, string>,
	touched: string[],
	env: Record<string, string> = { REBUILD_STEPPED: '1' },
	stored = false
): SitePhpDurableObject {
	const refuse = (what: string) => () => {
		touched.push(what);
		throw new Error(`${what} is not part of the rebuild poll`);
	};
	return {
		env,
		metaGet: (key: string) => {
			touched.push(`metaGet:${key}`);
			return meta[key] ?? null;
		},
		containerMissing: () => {
			touched.push('containerMissing');
			return !stored;
		},
		parkState: refuse('parkState'),
		runJson: refuse('runJson'),
		serveStatsSync: refuse('serveStatsSync'),
		sql: { exec: refuse('sql.exec') }
	} as unknown as SitePhpDurableObject;
}

describe('the rebuild poll route', () => {
	it('answers the stored job from its cfw_meta row, and holds while no container is stored', async () => {
		const touched: string[] = [];
		const res = await rebuildState(siteWith({ [STEP_JOB_KEY]: JSON.stringify(job) }, touched));
		expect(await res.json()).toEqual({
			rebuild: { job },
			stepSlot: {
				name: REBUILD_JOB,
				next: 0,
				steps: 1,
				startedAt: 1,
				failure: null,
				cont: null
			},
			held: true
		});
		expect(touched).toEqual([
			`metaGet:${STEP_JOB_KEY}`,
			`metaGet:${STEP_JOB_KEY}`,
			`metaGet:${STEP_JOB_KEY}`,
			'containerMissing',
			`metaGet:${FIRST_RUN_KEY}`
		]);
	});

	it('does not hold a claimed site for a missing container, so a render compiles it', async () => {
		const meta = { [STEP_JOB_KEY]: JSON.stringify(job), [FIRST_RUN_KEY]: '1' };
		const body = await (await rebuildState(siteWith(meta, []))).json();
		expect(body).toMatchObject({ rebuild: { job: { name: REBUILD_JOB } }, held: false });
	});

	it('answers a null job when no rebuild is stored', async () => {
		const touched: string[] = [];
		const res = await rebuildState(siteWith({}, touched));
		expect(await res.json()).toEqual({ rebuild: { job: null }, stepSlot: null, held: false });
		expect(touched).toEqual([
			`metaGet:${STEP_JOB_KEY}`,
			`metaGet:${STEP_JOB_KEY}`,
			`metaGet:${STEP_JOB_KEY}`,
			'containerMissing'
		]);
	});

	it('does not hold for a cut module enable: a render reads the stored container, as the serve path lets it', async () => {
		const enable = { name: 'cfw_enable_module', plan: ['lagoon_logs'], next: 0, startedAt: 1 };
		const cut = { ...enable, cont: { slices: 2, polls: 9, idle: 0, escalated: false } };
		const touched: string[] = [];
		const body = await (
			await rebuildState(siteWith({ [STEP_JOB_KEY]: JSON.stringify(cut) }, touched))
		).json();
		expect(body).toMatchObject({ rebuild: { job: null }, held: false });
		expect(body).toMatchObject({ stepSlot: { name: 'cfw_enable_module' } });
	});

	it('serves while a container job replaces a stored container', () => {
		const site = siteWith({ [STEP_JOB_KEY]: JSON.stringify(job) }, [], undefined, true);
		expect(renderHeld(site)).toBe(false);
	});

	it('holds a claim while a container is stored, since the claim installs the modules', () => {
		const claim = { name: REBUILD_JOB, plan: [CLAIM_STEP], next: 0, startedAt: 1 };
		const site = siteWith({ [STEP_JOB_KEY]: JSON.stringify(claim) }, [], undefined, true);
		expect(renderHeld(site)).toBe(true);
	});

	it('holds a stored container compiled for another driver', () => {
		const site = siteWith({ [DRIVER_DIGEST_KEY]: 'an-older-driver' }, [], undefined, true);
		expect(renderHeld(site)).toBe(true);
	});

	it('serves a stored container whose recorded digest is this driver, or that has none recorded', () => {
		const current = siteWith({ [DRIVER_DIGEST_KEY]: DRIVER_DIGEST }, [], undefined, true);
		const unrecorded = siteWith({}, [], undefined, true);
		expect(renderHeld(current)).toBe(false);
		expect(renderHeld(unrecorded)).toBe(false);
	});

	it('does not hold for a render job, which the serve path lets through', async () => {
		const render = { name: RENDER_JOB_NAME, plan: ['render'], next: 0, startedAt: 1, cont: {} };
		const body = await (
			await rebuildState(
				siteWith({ [STEP_JOB_KEY]: JSON.stringify(render) }, [], { REBUILD_STEPPED: '1' })
			)
		).json();
		expect(body).toMatchObject({ held: false });
	});

	it('does not hold for an uncut job that is not a rebuild, which a serve does not see', async () => {
		const enable = { name: 'cfw_enable_module', plan: ['lagoon_logs'], next: 0, startedAt: 1 };
		const body = await (
			await rebuildState(siteWith({ [STEP_JOB_KEY]: JSON.stringify(enable) }, []))
		).json();
		expect(body).toMatchObject({ held: false });
	});

	it('is the object route the front forwards to, and it answers under a lease', () => {
		expect(ROUTES['/__rebuild-state']).toBe(rebuildState);
		expect(routeTable().doRoute['/rebuild-state']).toBe('/__rebuild-state');
		expect(isGatedRoute('/__rebuild-state')).toBe(false);
	});
});

/** a site holding one stored rebuild job; each alarm arm is recorded and sets `alarmDueMs` as the object does */
function holdSite(now: { t: number }, arms: number[]) {
	const meta = new Map<string, string>([[STEP_JOB_KEY, JSON.stringify(job)]]);
	const site = {
		env: { REBUILD_STEPPED: '1', REBUILD_HOLD_MS: '0' },
		metaGet: (k: string) => meta.get(k) ?? null,
		nowMs: () => now.t,
		alarmDueMs: undefined as number | undefined,
		setAlarmAt: async (at: number) => {
			arms.push(at);
			site.alarmDueMs = at;
		}
	};
	return site;
}

describe('a claim whose install failed', () => {
	it('answers the reason once, then lets the next claim retry', async () => {
		const meta = new Map<string, string>([
			[
				'rebuild_last',
				JSON.stringify({ state: 'failed', kind: 'claim', error: 'no profile' })
			]
		]);
		const site = {
			env: { REBUILD_STEPPED: '1', KEEL_HEAVY_ROUTES: '0', REBUILD_HOLD_MS: '0' },
			sql: { exec: () => ({ toArray: () => [] }) },
			metaGet: (k: string) => meta.get(k) ?? null,
			metaSet: (k: string, v: string) => void meta.set(k, String(v)),
			nowMs: () => 1_000,
			alarmDueMs: undefined as number | undefined,
			setAlarmAt: async () => {}
		};

		const first = await holdForRebuild(site as never, 'claim');
		expect(first?.status).toBe(500);
		expect(await first?.json()).toMatchObject({ error: 'the install failed: no profile' });
		expect(meta.has(STEP_JOB_KEY)).toBe(false);

		const second = await holdForRebuild(site as never, 'claim');
		expect(second?.status).toBe(503);
		expect(meta.has(STEP_JOB_KEY)).toBe(true);
	});
});

describe('a held request while a job runs', () => {
	it('gets the loading page as a 200 for a navigation, without waiting', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = {
			...holdSite(now, arms),
			env: { REBUILD_STEPPED: '1', REBUILD_HOLD_MS: '60000' }
		};
		const started = Date.now();
		const res = await holdForRebuild(
			site as never,
			'claim',
			new Request('https://site.local/user/login', { headers: { accept: 'text/html' } })
		);
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(res?.status).toBe(200);
		expect(res?.headers.get('x-cfw-loading')).toBe('1');
		expect(res?.headers.get('x-cfw-rebuild')).toBe('running');
	});

	it('waits the configured bound for a request that is not a navigation, then answers 503', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = {
			...holdSite(now, arms),
			env: { REBUILD_STEPPED: '1', REBUILD_HOLD_MS: '120' }
		};
		const started = Date.now();
		const res = await holdForRebuild(site as never, 'claim');
		const waited = Date.now() - started;
		expect(res?.status).toBe(503);
		expect(res?.headers.get('x-cfw-rebuild')).toBe('running');
		expect(waited).toBeGreaterThanOrEqual(100);
		expect(waited).toBeLessThan(5_000);
	});
});

describe('the rebuild hold arms its alarm once per burst', () => {
	it('answers 503 and arms one alarm for a burst of holds at one time', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		const first = await holdForRebuild(site as never, 'claim');
		expect(first?.status).toBe(503);
		for (let i = 0; i < 49; i++) await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([1_001]);
	});

	it('leaves an alarm armed at or before the wanted time alone', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		site.alarmDueMs = 1_001;
		await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([]);
	});

	it('moves a later alarm in to the wanted time', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		site.alarmDueMs = 5_000;
		await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([1_001]);
	});

	it('leaves the alarm alone for a few seconds after the alarm fired, since the job re-arms it', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		await holdForRebuild(site as never, 'claim');
		// alarm-body.ts clears alarmDueMs on entry
		site.alarmDueMs = undefined;
		now.t = 3_000;
		await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([1_001]);
	});

	it('arms again once the alarm has fired and the window has passed', async () => {
		const now = { t: 1_000 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		await holdForRebuild(site as never, 'claim');
		site.alarmDueMs = undefined;
		now.t = 7_000;
		await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([1_001, 7_001]);
	});

	it('re-arms when the recorded alarm time has passed without a firing', async () => {
		const now = { t: 1_010 };
		const arms: number[] = [];
		const site = holdSite(now, arms);
		site.alarmDueMs = 1_000;
		await holdForRebuild(site as never, 'claim');
		expect(arms).toEqual([1_011]);
	});
});
