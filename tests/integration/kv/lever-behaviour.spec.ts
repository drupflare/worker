import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { SiteEnv } from '../../../src/env';
import { idleRearmMs, siteWarmEnabled } from '../../../src/ops/cron';
import {
	CSP_BASELINE,
	CSP_REPORT_IP_LIMIT,
	CSP_REPORT_MAX_BYTES,
	resetCspReportBudget
} from '../../../src/ops/csp';
import { edgePlanEnabled, resetEdgePlans } from '../../../src/ops/edge/plan';
import { imageEngine } from '../../../src/ops/image/transform';
import { mailDrainLimit, resolveMailTransport, type MailEnv } from '../../../src/ops/mail';
import {
	KV_OVERRIDABLE,
	resetPlanMemo,
	resetSettingsMemo,
	SETTINGS_KV_KEY,
	writeSettings
} from '../../../src/ops/plan';
import {
	affinityKey,
	chooseTarget,
	DEFAULT_REPLICA_LAG_MS,
	replicaCount,
	replicaLagMs,
	resetLaneBeliefs
} from '../../../src/ops/replica/routing';
import { writeForwardEnabled } from '../../../src/ops/replica/write-forwarding';
import { locationHint } from '../../../src/ops/site/id';
import { opcacheIni, opcacheMode } from '../../../src/runtime/opcache';
import worker from '../../../src/site';
import {
	argon2Enabled,
	backgroundPhpHold,
	fillSettleMs,
	shellAssemblyEnabled,
	sleepBudgetMs
} from '../../../src/site-do';
import {
	freshSite,
	inObject,
	markProvisioned,
	namedSite,
	pageFor,
	queuePath,
	seedPage,
	serveDirect,
	SESSION_COOKIE,
	statsOf,
	stubRender,
	tick,
	type ServeDo
} from '../../helpers/serve-do';

/**
 * Every configuration lever, proved to CHANGE something.
 *
 * `tests/unit/ops/plan-kv.spec.ts` proves each name is read out of KV and `kv/levers.spec.ts` proves
 * the value lands on the object's env. Neither says the value reaches a decision, and this project
 * has shipped three settings that read as configuration and did nothing -- `$_SERVER` assignments
 * Symfony never looks at, `setAccessible()` calls PHP stopped honouring in 8.1, and an anchored
 * regex against a string that always carries a query. See TECHNICAL_REPORT.md's decorative
 * configuration class.
 *
 * So every test here is a PAIR: the default produces observable A, the lever set produces observable
 * B, and A differs from B. Asserting B alone passes against a lever that does nothing whenever B
 * happens to be what the default already gives, which is the failure the pairing removes.
 *
 * The levers this file cannot pair on an observable are listed in the coverage test below, with the
 * reason each is there. `LAZY_FS_BUDGET_BYTES` is read by the lazy filesystem at mount time, so its
 * pair is `tests/integration/render/lazy-fs-budget.spec.ts` in the artifact lane; `ARGON2` and
 * `OPCACHE_MODE` reach PHP through `settings.php` and the interpreter constructor, so what is
 * drivable here is the decision each one feeds. `MEMORY_CACHE_BINS` reaches PHP the same way and
 * its pair is `tests/integration/render/memory-cache-bin.spec.ts`, which drives two arms differing by that
 * variable alone and reads the charged rows; `MEMORY_CACHE_MAX_ITEMS` bounds a PHP-side store and
 * its pair is the eviction case in the sibling's `tests/health-suite.php`.
 *
 * WRITING THIS FOUND A DEAD LEVER. `FILL_BATCH_WALL_MS` was on the allow-list, resolved per plan,
 * copied onto the object env and asserted through the plumbing by `kv/levers.spec.ts` -- and read by
 * nothing in `src/`. It could not have worked: the clock does not advance across a synchronous
 * `php._run()`, so wall clock cannot bound a batch from inside one, and the fill loop says so in a
 * comment. Removed 2026-09-08 rather than wired, because the guard it configured cannot exist.
 *
 * What an alarm has to be told not to do first.
 *
 * The producer takes a heap image once per pack generation and RETURNS from the firing, so a spec
 * asserting on the fill loop or the drain reads a firing that never got there.
 */
const QUIET_ALARM = { HEAP_IMAGE: '0', HEAP_SNAPSHOT: '0' };

/** the object's env carries bindings a spec has no use for; only the levers are being read */
const siteEnv = (vars: Record<string, string>) => vars as unknown as SiteEnv;

/**
 * Pushes this object's next firing an hour out.
 *
 * An alarm left armed at +1 ms fires whenever the runtime likes, including inside a later test in
 * this file, and it mutates the storage that test is reading.
 */
const quiesce = (site: ServeDo) => site.storage.setAlarm(Date.now() + 3_600_000);

type Bag = Record<string, (json: string) => string>;

/** the host bridge as PHP reaches it: one JSON string in, one JSON string out */
function bridgeOf(site: ServeDo): Bag {
	const bag: Bag = {};
	site.installCapabilities(bag);
	return bag;
}

const call = (bag: Bag, name: string, payload: unknown): Record<string, unknown> =>
	JSON.parse(bag[name]!(JSON.stringify(payload))) as Record<string, unknown>;

/** records the object NAME the front worker addressed and the options it passed */
function siteSpy(headers: Record<string, string> = {}) {
	const names: string[] = [];
	const options: Array<Record<string, unknown> | undefined> = [];
	return {
		names,
		options,
		namespace: {
			idFromName: (name: string) => {
				names.push(name);
				return { name, toString: () => name };
			},
			newUniqueId: () => ({ toString: () => 'unique' }),
			get: (_id: unknown, opts?: Record<string, unknown>) => {
				options.push(opts);
				return {
					fetch: async () =>
						new Response('<html><body>rendered</body></html>', {
							status: 200,
							headers: {
								'content-type': 'text/html; charset=UTF-8',
								'x-cfw-cache': 'RENDER',
								'x-cfw-generation': '7',
								...headers
							}
						})
				};
			}
		}
	};
}

/** one request through the real front worker with the namespace replaced */
async function through(
	path: string,
	overrides: Record<string, unknown> = {},
	init: RequestInit = {},
	spyHeaders: Record<string, string> = {}
) {
	const spy = siteSpy(spyHeaders);
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://cfw.local${path}`, init),
		{ ...env, SITE: spy.namespace, ...overrides } as unknown as typeof env,
		ctx
	);
	await res.text();
	await waitOnExecutionContext(ctx);
	return { res, names: spy.names, options: spy.options };
}

/** the tier header off the front worker, which is where the plan and edge levers are visible */
const planHeaderOf = (res: Response) => res.headers.get('x-cfw-plan');

/**
 * One `/__serve` against a fresh object, which reports the budget it decided.
 *
 * `render: true` hands it a stubbed interpreter, because paid's profile permits a cold boot and an
 * arm that boots takes a different branch from one that does not -- the budget would then be
 * compared across two response shapes rather than across two values.
 */
async function missWith(
	overrides: Record<string, unknown>,
	path: string,
	{ render = false }: { render?: boolean } = {}
) {
	const stub = freshSite();
	return inObject(stub, async (site) => {
		markProvisioned(site);
		site.env = { ...site.env, ...overrides };
		if (render) stubRender(site, (call) => pageFor(call.path));
		return serveDirect(site, path);
	});
}

describe('the fixture covers the allow-list', () => {
	it('names every lever this file drives or explains', () => {
		// a new entry with no behaviour pair fails here first, which is the same coverage claim
		// `kv/levers.spec.ts` makes about adoption
		const driven = [
			'RENDER_BUDGET_MS',
			'FILL_BATCH_SIZE',
			'HTTP_DRAIN_LIMIT',
			'MIRROR_LIMIT',
			'PREFILL',
			'GEN_BUCKET_MS',
			'MAIL_TRANSPORT',
			'MAIL_DRAIN_LIMIT',
			'SHELL_ASSEMBLY',
			'SITE_LOCATION_HINT',
			'REPLICA_COUNT',
			'REPLICA_LAG_MS',
			'SITE_WARM',
			'WARM_WINDOW',
			'WARM_INTERVAL_MS',
			'WARM_CEILING_MS',
			'KEEP_WARM_MS',
			'IDLE_CEILING_MS',
			'SLEEP_BUDGET_MS',
			'EDGE_PLAN',
			'ASSET_AGGREGATES',
			'RESPONSE_HEADERS',
			'REDIRECTS',
			'CSP_MODE',
			// paired in `replica/spool.spec.ts`, which drives the front worker with each on and off
			'SPOOL',
			'SPOOL_IMAGES',
			'SPOOL_VIDEO',
			'SPOOL_EMBEDS',
			'SPOOL_EXCLUDE'
		];
		// read by a consumer this lane cannot reach; see the block comment above
		const elsewhere = [
			'LAZY_FS_BUDGET_BYTES',
			'ARGON2',
			'OPCACHE_MODE',
			'MEMORY_CACHE_BINS',
			'MEMORY_CACHE_MAX_ITEMS'
		];
		// on the allow-list, adopted onto the object env, and read by nothing in `src/`
		const unread: string[] = [];
		expect([...driven, ...elsewhere, ...unread].sort()).toEqual([...KV_OVERRIDABLE].sort());
	});
});

/**
 * The plan and the render budget, off the same MISS.
 *
 * `x-cfw-inline-budget-ms` is what `inlineBudgetMs()` decided, and the plan chooses its default --
 * so one response carries both the profile lever and the number that overrides it.
 */
describe('PLAN and RENDER_BUDGET_MS move the inline budget', () => {
	it('gives both plans the same budget, because it bounds patience rather than spend', async () => {
		// free was 2,000 and is 10,000. `inlineBudgetMs` is not a billed resource -- wall time is
		// not charged against the CPU budget (4 ms of Worker CPU against 827 ms of wall, measured)
		// -- so it bounds how long a VISITOR waits, and a free visitor's patience is not smaller
		// than a paid one's. What it was really doing was refusing a cold boot, against an
		// alternative measured at 19,004 ms
		const free = await missWith({}, '/lever-plan-free', { render: true });
		const paid = await missWith({ PLAN: 'paid' }, '/lever-plan-paid', { render: true });
		expect(free.budgetMs).toBe(10_000);
		expect(paid.budgetMs).toBe(10_000);
	});

	it('takes an explicit budget over the plan default', async () => {
		const fallback = await missWith({}, '/lever-budget-default');
		const set = await missWith({ RENDER_BUDGET_MS: '7777' }, '/lever-budget-set');
		expect(fallback.budgetMs).toBe(10_000);
		expect(set.budgetMs).toBe(7777);
		// the same response names the plan the budget came from, so a free arm cannot read as paid.
		// `x-cfw-account-plan` since header version 2; `x-cfw-plan` is the edge-plan tier and always
		// was on the front worker, which is what made one name carry two answers
		expect(fallback.header('x-cfw-account-plan')).toBe('free');
	});
});

/**
 * The fill batch, counted on the queue the alarm drained.
 *
 * Six paths queued and one firing run by hand, so the observable is how many rows the batch left
 * behind rather than how long it took -- the wall clock does not advance across a render.
 */
describe('FILL_BATCH_SIZE bounds one alarm firing', () => {
	const filled = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...QUIET_ALARM, HTTP_DRAIN_ON_ALARM: '0', ...overrides };
			markProvisioned(site);
			stubRender(site, ({ path }) => pageFor(path));
			for (let i = 0; i < 6; i++) queuePath(site, `/batch-${i}`, { arm: false });
			await site.alarm();
			const depth = site.queueDepth();
			await quiesce(site);
			return depth;
		});
	};

	it('fills the plan default, and fewer when the lever says fewer', async () => {
		const fallback = await filled({});
		const set = await filled({ FILL_BATCH_SIZE: '2' });
		// free's profile is 5, so one of the six is left; at 2 four are
		expect(fallback).toBe(1);
		expect(set).toBe(4);
	});
});

/**
 * The deferred outbound queue, drained by the alarm rather than by the route.
 *
 * `drainHttpQueue()` takes a limit as an argument and has its own test; what is asserted here is the
 * one call site that reads the lever, which is `alarm()`.
 */
describe('HTTP_DRAIN_LIMIT bounds what one alarm fetches', () => {
	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	/**
	 * How many the firing fetched, not what the queue has left.
	 *
	 * The alarm queues its own declared fetches before draining, so a depth reading measures the
	 * limit plus whatever the schedule added.
	 */
	const fetched = async (host: string, overrides: Record<string, unknown>) => {
		globalThis.fetch = (async () => new Response('ok')) as unknown as typeof globalThis.fetch;
		const stub = freshSite();
		const stats = await inObject(stub, async (site) => {
			site.env = { ...site.env, ...QUIET_ALARM, ...overrides };
			markProvisioned(site);
			for (const n of [1, 2, 3, 4, 5]) site.queueHttp(`https://${host}/${n}`);
			await site.alarm();
			const stats = await statsOf(site);
			await quiesce(site);
			return stats;
		});
		return stats.lastHttpDrain?.drained?.length ?? 0;
	};

	it('drains the plan default, and fewer when the lever says fewer', async () => {
		// free's profile is 3
		expect(await fetched('drain-default.test', {})).toBe(3);
		expect(await fetched('drain-set.test', { HTTP_DRAIN_LIMIT: '1' })).toBe(1);
	});
});

/**
 * The R2 offload, counted on what one pass sent.
 *
 * `/__mirror` reads the lever when the caller names no limit of its own, which is the same value the
 * alarm's pass uses.
 */
describe('MIRROR_LIMIT bounds one mirror pass', () => {
	const mirrored = async (prefix: string, overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...overrides };
			markProvisioned(site);
			const bag = bridgeOf(site);
			for (let n = 0; n < 6; n++) {
				call(bag, 'cfwFileWrite', { uri: `public://${prefix}-${n}.txt`, b64: btoa('x') });
			}
			const res = await site.fetch(new Request('https://do.local/__mirror'));
			return (await res.json()) as { mirrored: number; noBucket?: boolean };
		});
	};

	it('sends the plan default, and more when the lever says more', async () => {
		const fallback = await mirrored('fallback', {});
		const set = await mirrored('set', { MIRROR_LIMIT: '5' });
		expect(fallback.noBucket, 'no FILES bucket, so nothing was measured').toBeUndefined();
		// free's profile is 2
		expect(fallback.mirrored).toBe(2);
		expect(set.mirrored).toBe(5);
	});
});

describe('R2_WRITES_PER_MONTH stops the mirrors when it is spent', () => {
	type MirrorPass = {
		mirrored?: number;
		budgetSpent?: boolean;
		pending: unknown[];
		r2: { used: number; budget: number; left: number } | null;
	};
	const queueFiles = (site: any, prefix: string) => {
		const bag = bridgeOf(site);
		for (let n = 0; n < 6; n++) {
			call(bag, 'cfwFileWrite', { uri: `public://${prefix}-${n}.txt`, b64: btoa('x') });
		}
	};
	const pass = async (site: any) =>
		(await (await site.fetch(new Request('https://do.local/__mirror'))).json()) as MirrorPass;

	it('spends no more than the budget, then leaves the rest queued', async () => {
		const passes = await inObject(freshSite(), async (site) => {
			site.env = { ...site.env, R2_WRITES_PER_MONTH: '3' };
			markProvisioned(site);
			queueFiles(site, 'budget');
			return [await pass(site), await pass(site), await pass(site)];
		});
		// free's mirror limit is 2, so the second pass is cut to the one write left
		expect(passes.map((p) => p.mirrored ?? 0)).toEqual([2, 1, 0]);
		expect(passes[2]?.budgetSpent).toBe(true);
		expect(passes[2]?.r2).toMatchObject({ used: 3, budget: 3, left: 0 });
		expect(passes[2]?.pending).toHaveLength(3);
	});

	it('turns both mirrors off at 0, on the alarm as well as by hand', async () => {
		const out = await inObject(freshSite(), async (site) => {
			site.env = { ...site.env, ...QUIET_ALARM, R2_WRITES_PER_MONTH: '0' };
			markProvisioned(site);
			queueFiles(site, 'off');
			await site.alarm();
			const stats = await statsOf(site);
			await quiesce(site);
			return { stats, manual: await pass(site) };
		});
		expect(out.stats.lastMirrorDrain?.budgetSpent).toMatchObject({ used: 0, budget: 0 });
		expect(out.manual.budgetSpent).toBe(true);
		expect(out.manual.pending).toHaveLength(6);
	});
});

/**
 * Prefill, which changes what a MISS MEANS rather than how fast one is.
 *
 * The manifest is a stand-in so the assertion holds on a checkout with no `prefill.json`; what is
 * under test is whether the lever reaches the branch that reads one.
 */
describe('PREFILL decides whether a site starts warm', () => {
	const PAGES = {
		'/prefilled': {
			html: '<html><body>seeded</body></html>',
			status: 200,
			contentType: 'text/html; charset=utf-8',
			renderMs: 3
		}
	};

	const prefill = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = {
				...site.env,
				ASSETS: { fetch: async () => Response.json(PAGES) },
				...overrides
			};
			markProvisioned(site);
			const out = await (
				site as unknown as {
					prefillServingTable(asked?: string): Promise<Record<string, unknown>>;
				}
			).prefillServingTable(undefined);
			// the off arm returns before it would have created the table, so the read makes it
			site.ensureServeTables();
			const rows = site.sql
				.exec('SELECT count(*) AS n FROM cfw_page WHERE path = ?', '/prefilled')
				.toArray();
			return { out, rows: Number(rows[0]?.n ?? 0) };
		});
	};

	it('seeds the serving table on free, and seeds nothing when the lever is off', async () => {
		const fallback = await prefill({});
		const off = await prefill({ PREFILL: '0' });
		expect(fallback.out.prefilled).toBe(1);
		expect(fallback.rows).toBe(1);
		expect(off.out.prefilled).toBe(0);
		expect(off.rows).toBe(0);
	});

	it('is off by default on paid, which is the plan branch under the lever', async () => {
		const paid = await prefill({ PLAN: 'paid' });
		expect(paid.out.prefilled).toBe(0);
		expect(paid.rows).toBe(0);
	});
});

/**
 * The generation pointer's window, observed on whether the edge tier can answer at all.
 *
 * The pointer is discovered once per window and the edge tier refuses without one, so a window
 * narrow enough that no two requests share it takes every request to the object. A tick between
 * requests is what makes that deterministic rather than a race against the millisecond.
 */
describe('GEN_BUCKET_MS decides whether the edge tier can be reached', () => {
	const walk = async (site: string, overrides: Record<string, unknown>, tries = 6) => {
		const tiers: (string | null)[] = [];
		for (let i = 0; i < tries; i++) {
			const ctx = createExecutionContext();
			const res = await worker.fetch(
				new Request(`https://cfw.local/serve?site=${site}&path=%2F`),
				{ ...env, ...overrides } as unknown as typeof env,
				ctx
			);
			await res.text();
			await waitOnExecutionContext(ctx);
			tiers.push(res.headers.get('x-cfw-cache'));
			await tick(3);
		}
		return tiers;
	};

	it('reaches EDGE at the configured window and never at a one-millisecond one', async () => {
		await inObject(namedSite('gen-wide'), (site) => {
			markProvisioned(site);
			seedPage(site, '/', '<title>wide</title>');
		});
		await inObject(namedSite('gen-narrow'), (site) => {
			markProvisioned(site);
			seedPage(site, '/', '<title>narrow</title>');
		});

		expect(await walk('gen-wide', {})).toContain('EDGE');
		// same page, same object, same worker: only the window width changed
		expect(await walk('gen-narrow', { GEN_BUCKET_MS: '1' })).not.toContain('EDGE');
	});
});

/**
 * Mail, through the bridge PHP calls rather than through the resolver alone.
 *
 * The site is given an SMTP endpoint so `auto` has something to choose, or both arms would refuse
 * and the pair would be two refusals with different wording.
 */
describe('MAIL_TRANSPORT decides whether a message is queued or refused', () => {
	const SMTP = {
		SMTP_HOST: 'smtp.lever.test',
		SMTP_PORT: '587',
		SMTP_USER: 'sender',
		SMTP_PASS: 'secret',
		MAIL_FROM: 'site@lever.test'
	};

	const send = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...SMTP, ...overrides };
			markProvisioned(site);
			const bag = bridgeOf(site);
			return call(bag, 'cfwMail', {
				to: 'someone@lever.test',
				from: 'site@lever.test',
				subject: 'lever',
				text: 'body'
			});
		});
	};

	it('queues through the configured transport, and refuses by name when switched off', async () => {
		const fallback = await send({});
		const off = await send({ MAIL_TRANSPORT: 'off' });
		expect(fallback.ok).toBe(true);
		expect(fallback.transport).toBe('smtp');
		expect(off.ok).toBe(false);
		expect(String(off.error)).toContain('MAIL_TRANSPORT=off');
	});

	it('resolves the same way in the function the bridge calls', () => {
		expect(resolveMailTransport(SMTP as MailEnv)).toHaveProperty('transport');
		expect(resolveMailTransport({ ...SMTP, MAIL_TRANSPORT: 'off' } as MailEnv)).toHaveProperty(
			'refusal'
		);
	});
});

describe('MAIL_DRAIN_LIMIT bounds one mail drain', () => {
	it('takes the lever over the default, and clamps a value past the subrequest budget', () => {
		expect(mailDrainLimit({})).toBe(5);
		expect(mailDrainLimit({ MAIL_DRAIN_LIMIT: '2' })).toBe(2);
		expect(mailDrainLimit({ MAIL_DRAIN_LIMIT: '2' })).not.toBe(mailDrainLimit({}));
		expect(mailDrainLimit({ MAIL_DRAIN_LIMIT: '400' })).toBe(25);
	});
});

/** the operator surface reports what the serving path will do, so one read covers both */
describe('SHELL_ASSEMBLY switches fragment assembly', () => {
	const enabled = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...overrides };
			markProvisioned(site);
			const res = await site.fetch(new Request('https://do.local/__shell?path=%2F'));
			return ((await res.json()) as { enabled: boolean }).enabled;
		});
	};

	it('is on by default and off when the lever says so', async () => {
		expect(await enabled({})).toBe(true);
		expect(await enabled({ SHELL_ASSEMBLY: '0' })).toBe(false);
	});

	it('agrees with the function the serving path calls', () => {
		expect(shellAssemblyEnabled(siteEnv({}))).toBe(true);
		expect(shellAssemblyEnabled(siteEnv({ SHELL_ASSEMBLY: '0' }))).toBe(false);
	});
});

/**
 * Placement, observed on the options the front worker hands `SITE.get()`.
 *
 * It applies at creation only, so there is nothing later to read it off; the argument is the whole
 * of the effect.
 */
describe('SITE_LOCATION_HINT reaches the namespace', () => {
	it('passes no options by default and a hint when one is set', async () => {
		// A DISTINCT PATH PER ARM, because the two used the same one and the second was answered by
		// the isolate page memo -- which is module state and survives between `through()` calls. It
		// passed only while the front worker built a stub EAGERLY on every request: once the stub
		// went lazy, a memo hit stopped calling `SITE.get()` at all and this read `undefined`.
		// That is the optimisation working, and the test was depending on the waste.
		const fallback = await through('/lever-hint-default');
		const set = await through('/lever-hint-set', { SITE_LOCATION_HINT: 'weur' });
		expect(fallback.options[0]).toBeUndefined();
		expect(set.options[0]).toEqual({ locationHint: 'weur' });
	});

	it('ignores a region that is not one, rather than passing it through', async () => {
		const nonsense = await through('/lever-hint', { SITE_LOCATION_HINT: 'mars' });
		expect(nonsense.options[0]).toBeUndefined();
		expect(locationHint({ SITE_LOCATION_HINT: 'weur' })).toBe('weur');
		expect(locationHint({ SITE_LOCATION_HINT: 'mars' })).toBeUndefined();
	});
});

/**
 * The read replica pool, observed on the object NAME the front worker addressed.
 *
 * A lane is the site name plus a suffix, so the routing decision is visible without a second object
 * existing. The session value is chosen by asking `chooseTarget()` which one lands off the primary,
 * because an affinity that hashes to lane 0 is a correct answer and would read as the lever failing.
 */
describe('REPLICA_COUNT and WRITE_FORWARD move which object answers', () => {
	beforeEach(() => resetLaneBeliefs());

	const SITE = 'cfw.local';

	/**
	 * A visitor path that routes off the primary, which is what decides the lane for a session.
	 *
	 * THIS USED TO SEARCH SESSION VALUES against a hand-built `s:` key. `affinityKey()` keys a
	 * session-carrying request on the PATH now, so a session chosen that way tells the router
	 * nothing -- it kept its own copy of a rule instead of asking the function that owns it.
	 */
	function pathOffPrimary(replicas: number): string {
		for (let i = 0; i < 64; i++) {
			const pathname = `/lane-probe-${i}`;
			const at = chooseTarget({
				site: SITE,
				method: 'GET',
				affinity: affinityKey({ session: 'a-session', pathname }),
				replicas,
				pathname: '/serve'
			});
			if (at.lane !== 0) return pathname;
		}
		throw new Error('no path routed off the primary');
	}

	it('addresses the site itself by default and a lane when a pool is configured', async () => {
		const cookie = { headers: { cookie: `${SESSION_COOKIE}=a-session` } };
		const path = pathOffPrimary(4);
		const fallback = await through(path, {}, cookie);
		const set = await through(path, { REPLICA_COUNT: '4' }, cookie);
		expect(fallback.names[0]).toBe(SITE);
		expect(set.names[0]).toMatch(/^cfw\.local#r[1-4]$/);
		expect(set.names[0]).not.toBe(fallback.names[0]);
		expect(replicaCount({})).toBe(0);
		expect(replicaCount({ REPLICA_COUNT: '4' })).toBe(4);
	});

	it('sends a write to a lane by default and to the primary when forwarding is off', async () => {
		const post: RequestInit = {
			method: 'POST',
			body: 'title=x',
			headers: {
				cookie: `${SESSION_COOKIE}=a-session`,
				'content-type': 'application/x-www-form-urlencoded'
			}
		};
		const path = pathOffPrimary(4);
		const fallback = await through(path, { REPLICA_COUNT: '4' }, post);
		const off = await through(path, { REPLICA_COUNT: '4', WRITE_FORWARD: '0' }, post);
		expect(fallback.names[0]).toMatch(/^cfw\.local#r[1-4]$/);
		expect(off.names[0]).toBe(SITE);
		expect(writeForwardEnabled({})).toBe(true);
		expect(writeForwardEnabled({ WRITE_FORWARD: '0' })).toBe(false);
	});
});

/**
 * The staleness bound a serving lane keeps itself inside.
 *
 * Observed on the alarm the lane armed: `alarmBody()` re-arms an idle lane four minutes out and
 * this pulls the firing in, so the lever IS the distance between now and the next alarm.
 */
describe('REPLICA_LAG_MS pulls in a serving lane firing', () => {
	const armedIn = async (name: string, overrides: Record<string, unknown>) => {
		const stub = namedSite(name);
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...QUIET_ALARM, ...overrides };
			markProvisioned(site);
			// one step at a time, because `canTransition()` refuses a jump
			for (const stage of ['RESTORING', 'VERIFIED', 'CATCHING_UP', 'ELIGIBLE', 'SERVING']) {
				site.setReplicaStage(stage);
			}
			if (site.replicaStage() !== 'SERVING') return null;
			await site.alarm();
			const at = await site.ctx.storage.getAlarm();
			const gap = at === null ? null : Number(at) - site.nowMs();
			await quiesce(site);
			return gap;
		});
	};

	it('bounds the gap at the default and widens it when the lever widens', async () => {
		const fallback = await armedIn('lag-default#r1', {});
		const set = await armedIn('lag-set#r1', { REPLICA_LAG_MS: '120000' });
		expect(fallback, 'the lane never reached SERVING').not.toBeNull();
		expect(fallback!).toBeLessThanOrEqual(DEFAULT_REPLICA_LAG_MS);
		expect(set!).toBeGreaterThan(DEFAULT_REPLICA_LAG_MS);
		expect(replicaLagMs({})).toBe(DEFAULT_REPLICA_LAG_MS);
		expect(replicaLagMs({ REPLICA_LAG_MS: '120000' })).toBe(120_000);
	});
});

/**
 * Warming, observed on the interval the object re-armed at.
 *
 * An idle object with no arrivals declines to warm itself, so the pair that separates is the default
 * against an explicit `SITE_WARM=1` -- which the predictor is forbidden to overrule.
 */
describe('SITE_WARM decides the idle re-arm', () => {
	const rearm = (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...overrides };
			markProvisioned(site);
			return (site as unknown as { thermalRearmMs(): number }).thermalRearmMs();
		});
	};

	it('re-arms inside the hibernation threshold only when warming is asked for', async () => {
		const fallback = await rearm({});
		const on = await rearm({ SITE_WARM: '1' });
		// declined by the policy: the cheapest re-arm; past hibernation 30 s adopted 36% and 60-120 s
		// 14-15% on 12 rotated deployed workers, so a shorter default buys a host lottery
		expect(fallback).toBe(240_000);
		expect(on).toBe(8_000);
		// a Durable Object hibernates at 10 s, so the two sit either side of staying resident
		expect(on).toBeLessThan(10_000);
		expect(fallback).toBeGreaterThan(10_000);
	});

	it('warms an idle paid site by default and leaves an idle free one to the thermal policy', async () => {
		expect(await rearm({ PLAN: 'paid' })).toBe(8_000);
		expect(await rearm({ PLAN: 'free' })).toBe(240_000);
		// an explicit choice still wins on either plan, and an operator's no gets the cheapest re-arm
		expect(await rearm({ PLAN: 'paid', SITE_WARM: '0' })).toBe(240_000);
	});

	it('agrees with the interval the cron module resolves', () => {
		expect(siteWarmEnabled({}, true)).toBe(true);
		expect(siteWarmEnabled({})).toBe(false);
		expect(siteWarmEnabled({ SITE_WARM: '0' }, true)).toBe(false);
		expect(idleRearmMs({ SITE_WARM: '1' })).toBe(8_000);
		expect(idleRearmMs({ SITE_WARM: '0' })).toBe(240_000);
	});

	it('warms inside a WARM_WINDOW and sleeps outside it, with SITE_WARM=0 still winning', async () => {
		// 2026-11-18 is a Wednesday; 15:00 UTC is 10:00 in New York and 07:00 in Los Angeles
		const wed = (hour: number, minute = 0) => Date.UTC(2026, 10, 18, hour, minute);
		const window = 'mon-fri 06:00-22:00 America/New_York';
		const env = { WARM_WINDOW: window };
		expect(siteWarmEnabled(env, false, wed(15))).toBe(true);
		expect(siteWarmEnabled(env, false, wed(3))).toBe(false);
		// the edges: the start is inside, the end is outside
		expect(siteWarmEnabled(env, false, wed(11, 0))).toBe(true);
		expect(siteWarmEnabled(env, false, wed(10, 59))).toBe(false);
		expect(siteWarmEnabled(env, false, wed(2, 59))).toBe(true);
		// weekends are outside a weekday window, and a paid plan does not override a closed window
		const sat = Date.UTC(2026, 10, 21, 15);
		expect(siteWarmEnabled(env, true, sat)).toBe(false);
		expect(siteWarmEnabled({ ...env, SITE_WARM: '0' }, true, wed(15))).toBe(false);
		expect(idleRearmMs(env, true, false, wed(15))).toBe(8_000);
		expect(idleRearmMs(env, true, true, sat)).toBe(240_000);
		// a window that does not parse is ignored rather than turning warming off
		expect(siteWarmEnabled({ WARM_WINDOW: 'sometimes' }, true, wed(3))).toBe(true);
	});

	/**
	 * THE WARM BRANCH READS WHAT THE SOLVER STORED, which is the wiring half of the item.
	 *
	 * `solveWarmInterval()`'s arithmetic is pinned in `tests/unit/ops/thermal.spec.ts`. What a unit
	 * test cannot ask is whether the object consults it at all -- and a policy function nothing
	 * calls is the defect class this repository has shipped most often.
	 */
	it('re-arms at the interval the object solved, and never past an explicit one', async () => {
		const stub = freshSite();
		const seen = await inObject(stub, async (site) => {
			site.env = { ...site.env, SITE_WARM: '1' };
			markProvisioned(site);
			const obj = site as unknown as {
				thermalRearmMs(): number;
				metaSet(k: string, v: string): void;
			};
			const before = obj.thermalRearmMs();
			// a window that has already climbed two steps, written the way the roll writes it
			obj.metaSet('render_window', `${site.nowMs() - 1_000}:900:9000:1`);
			const climbed = obj.thermalRearmMs();
			site.env = { ...site.env, WARM_INTERVAL_MS: '6000' };
			const stated = obj.thermalRearmMs();
			return { before, climbed, stated };
		});

		// the control: with nothing solved it is the verified interval, exactly as before
		expect(seen.before).toBe(8_000);
		expect(seen.climbed).toBe(9_000);
		// an operator who stated an interval is not overruled by what the object worked out
		expect(seen.stated).toBe(6_000);
	});

	it('re-arms past hibernation only when WARM_CEILING_MS raises the ceiling', async () => {
		const rearmWith = (overrides: Record<string, unknown>) =>
			inObject(freshSite(), async (site) => {
				site.env = { ...site.env, SITE_WARM: '1', ...overrides };
				markProvisioned(site);
				const obj = site as unknown as {
					thermalRearmMs(): number;
					metaSet(k: string, v: string): void;
				};
				obj.metaSet('render_window', `${site.nowMs() - 1_000}:900:20000:1:0`);
				return obj.thermalRearmMs();
			});
		expect(await rearmWith({ WARM_CEILING_MS: '30000' })).toBe(20_000);
		// the control: the same stored row with the lever unset is forced back under hibernation
		expect(await rearmWith({})).toBe(9_500);
		expect(await rearmWith({ WARM_CEILING_MS: '30000', RETAIN_INTERPRETER: '0' })).toBe(9_500);
	});

	/**
	 * THE IDLE FADE: `KEEP_WARM_MS` is its floor and `IDLE_CEILING_MS` its ceiling. Unset, the
	 * ceiling is the floor, so every pair's control arm is the constant 240 s re-arm as today.
	 */
	describe('the idle fade', () => {
		type FadeObj = {
			thermalRearmMs(queued?: boolean): number;
			lastRearm?: { ms: number; reason: string; idleForMs: number | null };
			lastRenderAtMs?: number;
			lanesMemo?: number;
			metaSet(k: string, v: string): void;
			nowMs(): number;
		};
		const fade = (
			overrides: Record<string, unknown>,
			arrange: (obj: FadeObj) => void = () => undefined,
			queued = false
		) =>
			inObject(freshSite(), async (site) => {
				site.env = { ...site.env, ...overrides };
				markProvisioned(site);
				const obj = site as unknown as FadeObj;
				arrange(obj);
				return { ms: obj.thermalRearmMs(queued), why: obj.lastRearm };
			});
		const idleFor = (ms: number) => (obj: FadeObj) => {
			obj.lastRenderAtMs = obj.nowMs() - ms;
		};

		it('holds the constant until IDLE_CEILING_MS lets the interval grow with idle time', async () => {
			const fixed = await fade({}, idleFor(900_000));
			const faded = await fade({ IDLE_CEILING_MS: '3600000' }, idleFor(900_000));
			expect(fixed.ms).toBe(240_000);
			expect(fixed.why?.reason).toBe('fixed');
			// the object clock moves a few ms between arranging the stamp and reading it
			expect(faded.ms).toBeGreaterThanOrEqual(900_000);
			expect(faded.ms).toBeLessThan(901_000);
			expect(faded.why?.reason).toBe('fade');
			const capped = await fade({ IDLE_CEILING_MS: '3600000' }, idleFor(86_400_000));
			expect(capped.ms).toBe(3_600_000);
			const recent = await fade({ IDLE_CEILING_MS: '3600000' }, idleFor(1_000));
			expect(recent.ms).toBe(240_000);
		});

		it('moves the floor with KEEP_WARM_MS, and the ceiling cannot sit under it', async () => {
			const fallback = await fade({}, idleFor(1_000));
			const set = await fade({ KEEP_WARM_MS: '60000' }, idleFor(1_000));
			expect(fallback.ms).toBe(240_000);
			expect(set.ms).toBe(60_000);
			const under = await fade(
				{ KEEP_WARM_MS: '600000', IDLE_CEILING_MS: '300000' },
				idleFor(86_400_000)
			);
			expect(under.ms).toBe(600_000);
		});

		it('holds the floor while work is queued or a pool is active, however long it has idled', async () => {
			const env = { IDLE_CEILING_MS: '3600000' };
			const quiet = await fade(env, idleFor(86_400_000));
			const queued = await fade(env, idleFor(86_400_000), true);
			const pooled = await fade(env, (obj) => {
				idleFor(86_400_000)(obj);
				obj.lanesMemo = 2;
			});
			expect(quiet.ms).toBe(3_600_000);
			expect(queued).toMatchObject({ ms: 240_000, why: { reason: 'floor:queue' } });
			expect(pooled).toMatchObject({ ms: 240_000, why: { reason: 'floor:lanes' } });
		});

		it('reads the idle time off the stored window, a window short, after a hibernation', async () => {
			const env = { IDLE_CEILING_MS: '3600000' };
			const stamped = await fade(env, (obj) => {
				obj.metaSet(
					'render_window',
					`${obj.nowMs() - 1_500_000}:9:8000:0:0:${obj.nowMs() - 1_200_000}`
				);
			});
			// 1,200,000 since the stamp, less the 900,000 the stamp may lag by
			expect(stamped.ms).toBeGreaterThanOrEqual(300_000);
			expect(stamped.ms).toBeLessThan(301_000);
			const legacy = await fade(env, (obj) => {
				obj.metaSet('render_window', `${obj.nowMs() - 1_500_000}:9:8000:0:0`);
			});
			expect(legacy.ms).toBeGreaterThanOrEqual(600_000);
			expect(legacy.ms).toBeLessThan(601_000);
			const unknown = await fade(env);
			expect(unknown).toMatchObject({ ms: 240_000, why: { reason: 'floor:no-activity' } });
		});

		it('reports the interval in force and why at /serve-stats, after a real firing', async () => {
			const seen = await inObject(freshSite(), async (site) => {
				site.env = { ...site.env, IDLE_CEILING_MS: '3600000' };
				markProvisioned(site);
				(site as unknown as FadeObj).lastRenderAtMs = site.nowMs() - 7_200_000;
				await site.alarm();
				return await statsOf(site);
			});
			expect((seen as unknown as { rearm: unknown }).rearm).toMatchObject({
				ms: 3_600_000,
				reason: 'ceiling'
			});
		});
	});

	it('counts a cold boot and writes it into the fifth field on the next roll', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			await site.fetch(new Request('https://cfw.local/__migrate?all=1&prefill=0'));
			const s = site as unknown as {
				php: unknown;
				coldsSinceFlush?: number;
				rendersSinceFlush?: number;
				ensurePhp(): Promise<unknown>;
				flushRenderWindow(nowMs: number): unknown;
				metaGet(k: string): string | undefined;
				metaSet(k: string, v: string): void;
			};
			s.php = undefined;
			s.coldsSinceFlush = 0;
			await s.ensurePhp();
			const counted = s.coldsSinceFlush;
			const now = site.nowMs();
			s.metaSet('render_window', `${now - 1_000_000}:5:8000:0:0`);
			s.rendersSinceFlush = 1;
			s.flushRenderWindow(now);
			return { counted, packed: s.metaGet('render_window'), left: s.coldsSinceFlush, now };
		});
		expect(out.counted).toBe(1);
		expect(out.packed).toBe(`${out.now}:1:8000:0:1`);
		expect(out.left).toBe(0);
	});

	// a build from before the fade rejects a six-field value and resets every warmed rate estimate,
	// so the row stays five fields until a ceiling is set, and a stale stamp is dropped when it is off
	it('writes the idle stamp as a sixth field only while the fade is on', async () => {
		const roll = async (ceiling: string | undefined, stored: string) =>
			inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://cfw.local/__migrate?all=1&prefill=0'));
				const s = site as unknown as {
					env: Record<string, unknown>;
					lastRenderAtMs?: number;
					rendersSinceFlush?: number;
					flushRenderWindow(nowMs: number): unknown;
					metaGet(k: string): string | undefined;
					metaSet(k: string, v: string): void;
				};
				if (ceiling === undefined) delete s.env.IDLE_CEILING_MS;
				else s.env.IDLE_CEILING_MS = ceiling;
				const now = site.nowMs();
				s.metaSet('render_window', stored.replace('NOW', String(now - 1_000_000)));
				s.lastRenderAtMs = now - 5_000;
				s.rendersSinceFlush = 1;
				s.flushRenderWindow(now);
				return { packed: s.metaGet('render_window') ?? '', now };
			});

		const off = await roll(undefined, 'NOW:5:8000:0:0');
		expect(off.packed.split(':')).toHaveLength(5);

		const staleStamp = await roll(undefined, 'NOW:5:8000:0:0:1700000000000');
		expect(staleStamp.packed.split(':')).toHaveLength(5);

		const on = await roll('3600000', 'NOW:5:8000:0:0');
		expect(on.packed.split(':')).toHaveLength(6);
		expect(on.packed.split(':')[5]).toBe(String(on.now - 5_000));
	});
});

/**
 * The compiled-plan tier in the front worker.
 *
 * `x-cfw-plan` reports what the tier decided, and `skip:not-wanted` is what it says about a request
 * it was never going to serve -- which is every request once the lever is off.
 */
describe('EDGE_PLAN switches the compiled-plan tier', () => {
	beforeEach(() => resetEdgePlans());

	const verdict = async (path: string, overrides: Record<string, unknown>) => {
		const out = await through(
			path,
			overrides,
			{ headers: { cookie: `${SESSION_COOKIE}=plan-lever` } },
			{ 'x-cfw-roles': 'authenticated,editor' }
		);
		return planHeaderOf(out.res);
	};

	it('samples toward a plan by default and declines every request when off', async () => {
		expect(await verdict('/lever-plan-on', {})).toBe('sampling');
		expect(await verdict('/lever-plan-off', { EDGE_PLAN: '0' })).toBe('skip:not-wanted');
		expect(edgePlanEnabled({})).toBe(true);
		expect(edgePlanEnabled({ EDGE_PLAN: '0' })).toBe(false);
	});
});

/**
 * The baked asset aggregates, applied at store time.
 *
 * The manifest is a stand-in rather than `assets/agg/`, which is a build artifact a clean checkout
 * does not have; the substitution is the same code either way.
 */
describe('ASSET_AGGREGATES rewrites what is stored', () => {
	const INDEX = {
		libraries: { 'test/lever': { js: 'lever-aggregate.js' } },
		files: { 'test/lever': { js: ['/modules/lever-a.js', '/modules/lever-b.js'] } }
	};
	const PAGE =
		'<html><body><script src="/modules/lever-a.js?v=1"></script>' +
		'<script src="/modules/lever-b.js?v=1"></script></body></html>';

	const store = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = {
				...site.env,
				ASSETS: { fetch: async () => Response.json(INDEX) },
				...overrides
			};
			markProvisioned(site);
			stubRender(site, () => ({
				html: PAGE,
				status: 200,
				contentType: 'text/html; charset=utf-8',
				renderMs: 5,
				bytes: PAGE.length,
				pageCache: 'MISS',
				dynamicCache: 'MISS',
				cacheTags: ['rendered']
			}));
			queuePath(site, '/aggregated', { arm: false });
			await site.fillOne('/aggregated');
			const row = site.sql
				.exec('SELECT html FROM cfw_page WHERE path = ?', '/aggregated')
				.toArray()[0];
			return String(row?.html ?? '');
		});
	};

	// THE LEVER IS ON IN `wrangler.jsonc` NOW, so this asserts what the lever DOES rather than what
	// the ambient default is. Both aggregators used to be off -- the pack forces
	// `css.preprocess`/`js.preprocess` false on the reasoning that `/agg/` handles it, and nothing
	// set `ASSET_AGGREGATES` -- so every page of every site shipped 64 asset tags against the
	// measured 13. A test pinned to the default would have to move every time the default does; a
	// test pinned to the difference does not.
	it('rewrites a stored page to the aggregates only when the lever is on', async () => {
		const off = await store({ ASSET_AGGREGATES: '0' });
		const on = await store({ ASSET_AGGREGATES: '1' });
		expect(off).toBe(PAGE);
		expect(off).toContain('/modules/lever-a.js');
		expect(on).toContain('/agg/lever-aggregate.js');
		expect(on).not.toContain('/modules/lever-a.js');
		expect(on.length).toBeLessThan(off.length);
	});

	it('is ON in the canonical config, which is what a visitor gets', async () => {
		// the default is the whole point of the change and is not observable from the arms above:
		// `store({})` inherits the pool's env, which carries the shipping vars
		const shipped = await store({});
		expect(shipped).toContain('/agg/lever-aggregate.js');
	});
});

/**
 * Which engine answers an image derivative, through the bridge the field formatter calls.
 *
 * PHP names a style and never an engine, so the URL it is handed is the whole of the effect.
 */
describe('IMAGE_ENGINE decides which derivative URL PHP is handed', () => {
	const urlFor = async (overrides: Record<string, unknown>) => {
		const stub = freshSite();
		return inObject(stub, async (site) => {
			site.env = { ...site.env, ...overrides };
			markProvisioned(site);
			const bag = bridgeOf(site);
			return call(bag, 'cfwImageUrl', {
				uri: 'public://lever.jpg',
				transform: { width: 220, height: 220, fit: 'cover' }
			});
		});
	};

	it('builds a worker transform by default and a Cloudflare Images URL when switched', async () => {
		const fallback = await urlFor({});
		const images = await urlFor({ IMAGE_ENGINE: 'images' });
		expect(fallback.engine).toBe('tinyimg');
		expect(images.engine).toBe('images');
		expect(String(images.url)).not.toBe(String(fallback.url));
		expect(imageEngine({})).toBe('tinyimg');
		expect(imageEngine({ IMAGE_ENGINE: 'images' })).toBe('images');
	});
});

/**
 * The two levers whose reader is the interpreter.
 *
 * Both reach PHP through something a spec here cannot construct -- the opcache arm is a constructor
 * argument and argon2 is a `settings.php` assignment -- so what is drivable is the decision each
 * one feeds, and it is asserted in both directions rather than only in the one the lever names.
 */
describe('OPCACHE_MODE and ARGON2 resolve before the interpreter is built', () => {
	it('emits different opcache ini for different arms', () => {
		const fallback = opcacheIni(opcacheMode(undefined));
		const file = opcacheIni(opcacheMode('file'));
		expect(opcacheMode(undefined)).toBe('off');
		expect(opcacheMode('file')).toBe('file');
		expect(file).not.toEqual(fallback);
		// an unrecognised arm falls back rather than passing a name the build cannot honour
		expect(opcacheIni(opcacheMode('nonsense'))).toEqual(fallback);
	});

	it('keeps argon2 off until an operator asks, because enabling it rehashes every login', () => {
		expect(argon2Enabled(siteEnv({}))).toBe(false);
		expect(argon2Enabled(siteEnv({ ARGON2: '1' }))).toBe(true);
		expect(argon2Enabled(siteEnv({ ARGON2: '0' }))).toBe(false);
	});
});

describe('SLEEP_BUDGET_MS sizes the wait a parked sleep may take', () => {
	it('gives a visitor request the value and an alarm fifteen times it', () => {
		expect(sleepBudgetMs({ SLEEP_BUDGET_MS: '750' } as never, 'request')).toBe(750);
		expect(sleepBudgetMs({ SLEEP_BUDGET_MS: '750' } as never, 'alarm')).toBe(11_250);
	});
	it('defaults to 2 s and 30 s, and caps a runaway value', () => {
		expect(sleepBudgetMs({} as never, 'request')).toBe(2000);
		expect(sleepBudgetMs({} as never, 'alarm')).toBe(30_000);
		expect(sleepBudgetMs({ SLEEP_BUDGET_MS: '99999999' } as never, 'request')).toBe(60_000);
	});
});

describe('FILL_SETTLE_MS holds background PHP off a young interpreter', () => {
	it('defaults to 60 s, honours 0 and caps a runaway value', () => {
		expect(fillSettleMs({} as never)).toBe(60_000);
		expect(fillSettleMs({ FILL_SETTLE_MS: '' } as never)).toBe(60_000);
		expect(fillSettleMs({ FILL_SETTLE_MS: '0' } as never)).toBe(0);
		expect(fillSettleMs({ FILL_SETTLE_MS: 'soon' } as never)).toBe(60_000);
		expect(fillSettleMs({ FILL_SETTLE_MS: '99999999' } as never)).toBe(600_000);
	});
	it('holds until the boot plus the window, and never without a boot or a window', () => {
		expect(backgroundPhpHold(1_000, 5_000, 60_000)).toBe(61_000);
		expect(backgroundPhpHold(1_000, 61_000, 60_000)).toBeUndefined();
		expect(backgroundPhpHold(undefined, 5_000, 60_000)).toBeUndefined();
		expect(backgroundPhpHold(1_000, 5_000, 0)).toBeUndefined();
	});
});

describe('CSP_MODE sets a baseline policy at the front worker', () => {
	const html = { 'content-type': 'text/html; charset=UTF-8' };

	// the plan is memoised per site for a window, so one arm's `PLAN` would answer for the next
	beforeEach(() => {
		resetPlanMemo();
		resetSettingsMemo();
	});

	it('sends none on free, report-only on paid, and the enforcing header when asked', async () => {
		const free = await through('/csp-free');
		expect(free.res.headers.has('content-security-policy')).toBe(false);
		expect(free.res.headers.has('content-security-policy-report-only')).toBe(false);

		resetPlanMemo();
		const paid = await through('/csp-paid', { PLAN: 'paid' });
		expect(paid.res.headers.get('content-security-policy-report-only')).toBe(CSP_BASELINE);
		expect(paid.res.headers.has('content-security-policy')).toBe(false);

		const enforced = await through('/csp-enforce', { CSP_MODE: 'enforce' });
		expect(enforced.res.headers.get('content-security-policy')).toBe(CSP_BASELINE);
		expect(enforced.res.headers.has('content-security-policy-report-only')).toBe(false);
	});

	it('lets off switch it off on a paid site', async () => {
		const { res } = await through('/csp-paid-off', { PLAN: 'paid', CSP_MODE: 'off' });
		expect(res.headers.has('content-security-policy-report-only')).toBe(false);
	});

	it('reads the mode from the settings document in KV', async () => {
		const kv = (env as unknown as { CONFIG_KV: KVNamespace }).CONFIG_KV;
		await writeSettings(kv, { CSP_MODE: 'enforce' });
		try {
			const { res } = await through('/csp-kv');
			expect(res.headers.get('content-security-policy')).toBe(CSP_BASELINE);
		} finally {
			await kv.delete(SETTINGS_KV_KEY);
			resetSettingsMemo();
		}
	});

	it('loses to a policy the module set', async () => {
		const policy = "default-src 'none'";
		const { res } = await through(
			'/csp-module',
			{ CSP_MODE: 'enforce' },
			{},
			{ ...html, 'content-security-policy': policy }
		);
		expect(res.headers.get('content-security-policy')).toBe(policy);
	});

	it('loses to an operator rule, and a rule can remove it', async () => {
		const set = JSON.stringify([
			{ path: '/csp-rule', set: { 'Content-Security-Policy': "default-src 'self'" } },
			{ path: '/csp-removed', set: { 'Content-Security-Policy': '' } }
		]);
		const ruled = await through('/csp-rule', { CSP_MODE: 'enforce', RESPONSE_HEADERS: set });
		expect(ruled.res.headers.get('content-security-policy')).toBe("default-src 'self'");
		const removed = await through('/csp-removed', {
			CSP_MODE: 'enforce',
			RESPONSE_HEADERS: set
		});
		expect(removed.res.headers.has('content-security-policy')).toBe(false);
	});
});

describe('POST /csp-report answers in the front worker', () => {
	const report = JSON.stringify({
		'csp-report': {
			'document-uri': 'https://cfw.local/node/1?secret=1',
			'blocked-uri': 'https://other.example/a.js?k=v',
			'violated-directive': "object-src 'none'",
			'script-sample': 'x'
		}
	});
	const post = (body: string, headers: Record<string, string> = {}) =>
		through(
			'/csp-report',
			{},
			{
				method: 'POST',
				body,
				headers: {
					'content-type': 'application/csp-report',
					'cf-connecting-ip': '7.7.7.7',
					...headers
				}
			}
		);
	let logged: MockInstance<typeof console.log>;
	const lines = () =>
		logged.mock.calls.filter((call) => call[0] === 'cfw-csp-report').map((call) => call[1]);

	beforeEach(() => {
		resetCspReportBudget();
		logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
	});
	afterEach(() => logged.mockRestore());

	it.each(['application/csp-report', 'application/reports+json; charset=utf-8'])(
		'answers 204 for %s, logs one structured line, and never addresses the object',
		async (type) => {
			const body =
				type === 'application/csp-report'
					? report
					: JSON.stringify([
							{
								type: 'csp-violation',
								body: {
									documentURL: 'https://cfw.local/node/1?secret=1',
									blockedURL: 'https://other.example/a.js?k=v',
									effectiveDirective: "object-src 'none'",
									sample: 'x'
								}
							}
						]);
			const { res, names } = await post(body, { 'content-type': type });
			expect(res.status).toBe(204);
			expect(names, 'no object was addressed').toEqual([]);
			expect(lines()).toEqual([
				{
					site: expect.any(String),
					blockedUri: 'https://other.example/a.js',
					violatedDirective: "object-src 'none'",
					documentPath: '/node/1',
					sample: 'x'
				}
			]);
		}
	);

	it('refuses a body over 8 KiB by its declared length and by what it carries', async () => {
		const big = 'x'.repeat(CSP_REPORT_MAX_BYTES + 1);
		const declared = await post(big, { 'content-length': String(big.length) });
		expect(declared.res.status).toBe(413);
		// a stream declares no length, so the cap has to count what is read
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(big));
				controller.close();
			}
		});
		const { res } = await through(
			'/csp-report',
			{},
			{
				method: 'POST',
				body: stream,
				headers: { 'content-type': 'application/csp-report', 'cf-connecting-ip': '7.7.7.7' }
			}
		);
		expect(res.status).toBe(413);
		expect(lines()).toEqual([]);
	});

	it('refuses another content type, another method and a body that is not a report', async () => {
		expect((await post(report, { 'content-type': 'application/json' })).res.status).toBe(415);
		expect((await post(report, { 'content-type': 'text/plain' })).res.status).toBe(415);
		expect((await post('not json')).res.status).toBe(400);
		const get = await through('/csp-report');
		expect(get.res.status).toBe(405);
		expect(get.res.headers.get('allow')).toBe('POST');
		expect(lines()).toEqual([]);
	});

	it('answers 204 with no log line once an address is over its budget', async () => {
		let last = 0;
		for (let i = 0; i < CSP_REPORT_IP_LIMIT + 1; i++) last = (await post(report)).res.status;
		expect(last).toBe(204);
		expect(lines()).toHaveLength(CSP_REPORT_IP_LIMIT);
		// a different address is not held back by the first one's spend
		const other = await post(report, { 'cf-connecting-ip': '8.8.8.8' });
		expect(other.res.status).toBe(204);
		expect(lines()).toHaveLength(CSP_REPORT_IP_LIMIT + 1);
	});

	it('counts a refused report against the budget too, since the request is the cost', async () => {
		for (let i = 0; i < CSP_REPORT_IP_LIMIT; i++) await post('not json');
		const over = await post('not json');
		expect(over.res.status).toBe(204);
	});
});

describe('RESPONSE_HEADERS and REDIRECTS shape what the front worker answers', () => {
	const rules = JSON.stringify([
		{
			path: '/blog/*',
			set: { 'X-Frame-Options': 'DENY', 'Set-Cookie': 'a=b', 'x-cfw-cache': 'lie' }
		}
	]);
	const moves = JSON.stringify([
		{ from: '/old', to: '/new', status: 302 },
		{ from: '/news/*', to: 'https://example.org/archive/*' },
		{ from: '/settings', to: '/elsewhere' }
	]);

	it('sets a header on a matching path and on nothing else', async () => {
		const bare = await through('/blog/post');
		const set = await through('/blog/post', { RESPONSE_HEADERS: rules });
		const other = await through('/about', { RESPONSE_HEADERS: rules });
		expect(bare.res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
		expect(set.res.headers.get('x-frame-options')).toBe('DENY');
		expect(other.res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
	});

	it('sends the security defaults on a document, an owner route and a redirect', async () => {
		const expected = {
			'x-content-type-options': 'nosniff',
			'x-frame-options': 'SAMEORIGIN',
			'referrer-policy': 'strict-origin-when-cross-origin',
			'strict-transport-security': 'max-age=31536000'
		};
		const moves = JSON.stringify([{ from: '/old', to: '/new' }]);
		const answers = [
			await through('/about'),
			await through('/settings'),
			await through('/__serve'),
			await through('/old', { REDIRECTS: moves })
		];
		for (const { res } of answers) {
			for (const [name, value] of Object.entries(expected)) {
				expect(res.headers.get(name), `${res.status} ${name}`).toBe(value);
			}
			expect(res.headers.get('content-security-policy')).toBeNull();
		}
		expect(answers[3]!.res.status).toBe(301);
	});

	it('sends HSTS over https only', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request('http://cfw.local/about'),
			{ ...env, SITE: siteSpy().namespace } as unknown as typeof env,
			ctx
		);
		await res.text();
		await waitOnExecutionContext(ctx);
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('strict-transport-security')).toBeNull();
	});

	it('lets a rule replace a default and remove one with an empty value', async () => {
		const set = JSON.stringify([
			{ path: '/*', set: { 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': '' } }
		]);
		const { res } = await through('/about', { RESPONSE_HEADERS: set });
		expect(res.headers.get('referrer-policy')).toBe('no-referrer');
		expect(res.headers.has('x-frame-options')).toBe(false);
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
	});

	describe('the order is default, then module, then operator rule', () => {
		const POLICY = "default-src 'self'; frame-ancestors 'none'";
		const fromModule = { 'x-frame-options': 'DENY', 'content-security-policy': POLICY };

		it('lets a header the module set beat the default, and fills the rest', async () => {
			const { res } = await through('/order-module', {}, {}, fromModule);
			expect(res.headers.get('x-frame-options')).toBe('DENY');
			expect(res.headers.get('content-security-policy')).toBe(POLICY);
			expect(res.headers.get('x-content-type-options')).toBe('nosniff');
			expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
		});

		it('lets an operator rule beat the module and the default together', async () => {
			const set = JSON.stringify([
				{ path: '/order-rule', set: { 'X-Frame-Options': 'SAMEORIGIN', 'X-Other': '1' } }
			]);
			const { res } = await through('/order-rule', { RESPONSE_HEADERS: set }, {}, fromModule);
			expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
			expect(res.headers.get('x-other')).toBe('1');
			expect(res.headers.get('content-security-policy')).toBe(POLICY);
		});

		it('lets an empty rule value remove a module header', async () => {
			const set = JSON.stringify([
				{ path: '/order-remove', set: { 'Content-Security-Policy': '' } }
			]);
			const { res } = await through(
				'/order-remove',
				{ RESPONSE_HEADERS: set },
				{},
				fromModule
			);
			expect(res.headers.has('content-security-policy')).toBe(false);
			expect(res.headers.get('x-frame-options')).toBe('DENY');
		});

		it('keeps the module header where a rule names other headers', async () => {
			const set = JSON.stringify([
				{ path: '/order-other', set: { 'Referrer-Policy': 'no-referrer' } }
			]);
			const { res } = await through(
				'/order-other',
				{ RESPONSE_HEADERS: set },
				{},
				fromModule
			);
			expect(res.headers.get('referrer-policy')).toBe('no-referrer');
			expect(res.headers.get('x-frame-options')).toBe('DENY');
		});
	});

	it("cannot set a cookie or overwrite this project's own headers", async () => {
		const set = await through('/blog/post', { RESPONSE_HEADERS: rules });
		expect(set.res.headers.get('set-cookie')).toBeNull();
		expect(set.res.headers.get('x-cfw-cache')).not.toBe('lie');
	});

	it('answers a redirect before routing, and only where a rule matches', async () => {
		const none = await through('/old');
		const moved = await through('/old?a=1', { REDIRECTS: moves });
		expect(none.res.status).toBe(200);
		expect(moved.res.status).toBe(302);
		expect(moved.res.headers.get('location')).toBe('https://cfw.local/new?a=1');
		expect(moved.names, 'no object was addressed').toEqual([]);
		const splat = await through('/news/2026/story', { REDIRECTS: moves });
		expect(splat.res.status).toBe(301);
		expect(splat.res.headers.get('location')).toBe('https://example.org/archive/2026/story');
		expect((await through('/about', { REDIRECTS: moves })).res.status).toBe(200);
	});

	it('never captures an owner route', async () => {
		const res = await through('/settings', { REDIRECTS: moves });
		expect(res.res.headers.get('x-cfw-redirect')).toBeNull();
	});
});
