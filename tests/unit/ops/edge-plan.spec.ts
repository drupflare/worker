import { beforeEach, describe, expect, it } from 'vitest';
import {
	believedCsrf,
	believedGeneration,
	believedSessionTokens,
	cookieFingerprint,
	EDGE_PLAN_ENTRIES,
	edgePlanFenceDrops,
	edgePlanKey,
	edgePlanKvKey,
	edgePlanRefused,
	edgePlanStats,
	forgetIfRotated,
	forgetWitness,
	GENERATION_TRUST_MS,
	hasEdgePlan,
	identityHeader,
	isRedirectStatus,
	lookupEdgePlan,
	noteEdgeRender,
	parseRenewalReply,
	PLAN_COMPILE_ATTEMPTS,
	PLAN_TTL_MS,
	planEligibility,
	privatePlanKey,
	readEdgePlan,
	readRedirectPlan,
	redirectPlanBody,
	rememberCsrf,
	rememberEdgeGeneration,
	rememberSessionTokens,
	rememberTagDeltas,
	resetEdgePlans,
	ROLE_TRUST_MS,
	rotatesSession,
	runEdgePlan,
	SAMPLES_PER_COMPILE,
	shouldCheckKv,
	storeEdgePlan,
	withDeadline,
	writeEdgePlan,
	type EdgePlanEnv
} from '../../../src/ops/edge/plan';
import {
	compilePlan,
	randomBuildToken,
	unservableSlots,
	volatileSamples,
	type RenderPlan
} from '../../../src/ops/render-plan';

/**
 * The front worker's compiled-plan tier.
 *
 * The key is the ROLE SET, and two properties replace what the cookie key used to give for free: a
 * plan is compiled only from two DIFFERENT sessions of that role set, so anything constant for one
 * user and different for another shows up as a region the compiler cannot name and the plan is
 * refused; and it is served to a session only once that session's own render has agreed with it.
 * Everything else here is a refusal.
 */

const SITE = 'example.test';
const PATH = '/admin/content';
const ROLES = 'authenticated,editor';
const SESSION_NAME = 'SSESS0123456789abcdef0123456789ab';
const COOKIE_A = `${SESSION_NAME}=alpha-session-value`;
const COOKIE_B = `${SESSION_NAME}=bravo-session-value`;

/** a page with no per-request value at all, which is 48.4% of authenticated routes */
const staticPage = (n = 1) => `<html><body>${'x'.repeat(200)}<p>page ${n}</p></body></html>`;

/**
 * a page whose only variation is something no recogniser names, so the compile must refuse; markup
 * rather than a count, since a count is a volatile region and a private key serves those
 */
const opaquePage = (n: number) =>
	`<html><body>${'x'.repeat(200)}<span>unread: ${'<b>'.repeat(n)}</span>${'y'.repeat(200)}</body></html>`;

function accepted(overrides: Partial<Parameters<typeof planEligibility>[0]> = {}) {
	return planEligibility({
		method: 'GET',
		status: 200,
		doCache: 'RENDER',
		contentType: 'text/html; charset=UTF-8',
		setCookie: [],
		personalised: true,
		generation: 7,
		cookie: COOKIE_A,
		...overrides
	});
}

/** the smallest KV stand-in `readEdgePlan`/`writeEdgePlan` need */
function fakeKv() {
	const map = new Map<string, string>();
	let reads = 0;
	return {
		map,
		reads: () => reads,
		env: {
			PAGE_KV: {
				async get(key: string) {
					reads++;
					return map.get(key) ?? null;
				},
				async put(key: string, value: string) {
					map.set(key, value);
				},
				async delete(key: string) {
					map.delete(key);
				}
			}
		} as unknown as EdgePlanEnv
	};
}

describe('the plan key', () => {
	beforeEach(() => resetEdgePlans());

	it('separates two sessions, which is the whole safety argument', () => {
		const a = edgePlanKey(SITE, COOKIE_A, PATH);
		const b = edgePlanKey(SITE, COOKIE_B, PATH);
		expect(a).not.toBe(b);

		const plan = compilePlan(staticPage(), staticPage(), PATH);
		storeEdgePlan(a, plan);
		expect(lookupEdgePlan(a)).not.toBeUndefined();
		// the second session cannot reach the first session's page by any key it can construct
		expect(lookupEdgePlan(b)).toBeUndefined();
	});

	it('separates two generations, two sites and two paths', () => {
		const base = edgePlanKey(SITE, COOKIE_A, PATH);
		expect(edgePlanKey('other.test', COOKIE_A, PATH)).not.toBe(base);
		expect(edgePlanKey(SITE, COOKIE_A, '/admin/content?page=1')).not.toBe(base);
	});

	it('hashes the cookie for KV, so the credential is not the key an operator lists', async () => {
		const one = await cookieFingerprint(COOKIE_A);
		const two = await cookieFingerprint(COOKIE_A);
		const other = await cookieFingerprint(COOKIE_B);
		expect(one).toMatch(/^[0-9a-f]{32}$/);
		expect(one).toBe(two);
		expect(one).not.toBe(other);
		const key = edgePlanKvKey(SITE, 3, one, PATH);
		expect(key).toContain(one);
		expect(key).not.toContain('alpha-session-value');
	});
});

describe('eligibility', () => {
	it('accepts an authenticated HTML render', () => {
		expect(accepted()).toEqual({ ok: true });
		// a shell VERIFY is a real page Drupal produced for this visitor, so it qualifies too
		expect(accepted({ doCache: 'VERIFY' })).toEqual({ ok: true });
	});

	it.each([
		['a submission', { method: 'POST' }, 'skip:post'],
		['anonymous traffic', { personalised: false }, 'skip:not-personalised'],
		['a request with no cookie', { cookie: '' }, 'skip:no-cookie'],
		['a redirect', { status: 302 }, 'skip:302'],
		['a warming placeholder', { doCache: 'MISS' }, 'skip:MISS'],
		['a response with no generation', { generation: undefined }, 'skip:no-generation'],
		[
			'a rotated session',
			{ setCookie: [`${SESSION_NAME}=rotated-value; path=/`] },
			'skip:set-cookie'
		],
		['a JSON response', { contentType: 'application/json' }, 'skip:not-html']
	])('refuses %s', (_label, overrides, reason) => {
		expect(accepted(overrides)).toEqual({ ok: false, reason });
	});

	/**
	 * THE REFUSAL THAT REFUSED EVERYTHING.
	 *
	 * PHP re-emits the session cookie on every `session_start()` when `session.cookie_lifetime` is
	 * non-zero, and Drupal ships 2000000. Asking whether the response carried `Set-Cookie` therefore
	 * answered yes on every authenticated page on every site, and the tier never compiled anything.
	 * Measured on a running site before the fix: `x-cfw-plan: skip:set-cookie`, six requests in a
	 * row, the value byte-identical to the jar's each time.
	 */
	it('accepts the session cookie PHP re-sends unchanged on every request', () => {
		const resent = `${SESSION_NAME}=alpha-session-value; expires=Wed, 30 Sep 2026 23:53:18 GMT; Max-Age=2000000; path=/; HttpOnly; SameSite=Lax`;
		expect(rotatesSession(COOKIE_A, [resent])).toBe(false);
		expect(accepted({ setCookie: [resent] })).toEqual({ ok: true });
	});

	it.each([
		['a new session id', [`${SESSION_NAME}=rotated`], true],
		['a logout that clears it', [`${SESSION_NAME}=deleted; Max-Age=0`], true],
		['a cookie the request never held', ['Drupal.visitor.name=alice'], true],
		['a malformed line', ['garbage'], true],
		['no cookie at all', [], false],
		['a settings clock', ['wp-settings-time-1=1798417000; path=/'], false],
		['expiring a cookie the request never held', ['wp-settings-1=deleted; Max-Age=0'], false]
	])('treats %s as a rotation: %s', (_label, lines, rotated) => {
		expect(rotatesSession(COOKIE_A, lines as string[])).toBe(rotated);
	});
});

describe('the generation fence', () => {
	beforeEach(() => resetEdgePlans());

	it('knows nothing until a response teaches it', () => {
		expect(believedGeneration(SITE, 1_000)).toBeUndefined();
		rememberEdgeGeneration(SITE, 12, 1_000);
		expect(believedGeneration(SITE, 1_000)).toBe(12);
	});

	it('trusts a generation learned 30 s ago, so an idle editor still gets its plan', () => {
		rememberEdgeGeneration(SITE, 12, 1_000);
		expect(believedGeneration(SITE, 1_000 + 30_000)).toBe(12);
	});

	it('stops trusting a generation it has not re-learned, which is what bounds staleness', () => {
		rememberEdgeGeneration(SITE, 12, 1_000);
		expect(believedGeneration(SITE, 1_000 + GENERATION_TRUST_MS - 1)).toBe(12);
		expect(believedGeneration(SITE, 1_000 + GENERATION_TRUST_MS)).toBeUndefined();
	});
});

describe('compiling from renders', () => {
	beforeEach(() => resetEdgePlans());

	it('needs three renders and discards the first', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		// the shape the asset-library warm-up produces: render 1 differs from every later one
		expect(noteEdgeRender(key, PATH, staticPage(0), Date.now(), COOKIE_A)).toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_A)).toBeUndefined();
		const plan = noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_B);
		expect(plan).not.toBeUndefined();
		// compiled from renders 2 and 3, so it reproduces THOSE bytes; a compile that had used
		// render 1 would have found an unnamed varying region and refused
		expect(runEdgePlan(plan as RenderPlan)).toBe(staticPage(1));
		expect(Object.keys((plan as RenderPlan).slots)).toHaveLength(0);
	});

	it('compiles from two renders when the first was warm', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(
			noteEdgeRender(
				key,
				PATH,
				staticPage(1),
				Date.now(),
				COOKIE_A,
				false,
				{},
				undefined,
				false
			)
		).toBeUndefined();
		const plan = noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			Date.now(),
			COOKIE_B,
			false,
			{},
			undefined,
			false
		);
		expect(plan).not.toBeUndefined();
		expect(runEdgePlan(plan as RenderPlan)).toBe(staticPage(1));
	});

	it('discards a cold render and compiles from the warm renders after it', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const now = Date.now();
		// the first render of a route, cold: it differs from every render after it
		expect(
			noteEdgeRender(key, PATH, staticPage(0), now, COOKIE_A, false, {}, undefined, true)
		).toBeUndefined();
		expect(
			noteEdgeRender(key, PATH, staticPage(1), now, COOKIE_A, false, {}, undefined, false)
		).toBeUndefined();
		const plan = noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			now,
			COOKIE_B,
			false,
			{},
			undefined,
			false
		);
		expect(plan).not.toBeUndefined();
		expect(runEdgePlan(plan as RenderPlan)).toBe(staticPage(1));
	});

	it('never compiles a warm pair from one session', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const now = Date.now();
		expect(
			noteEdgeRender(key, PATH, staticPage(1), now, COOKIE_A, false, {}, undefined, false)
		).toBeUndefined();
		expect(
			noteEdgeRender(key, PATH, staticPage(1), now, COOKIE_A, false, {}, undefined, false)
		).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
	});

	/** one compile's worth of renders, the last from a second session so the pair is eligible */
	const feedOneCompile = (key: string, page: (i: number) => string, from: number): void => {
		for (let i = 0; i < SAMPLES_PER_COMPILE; i++) {
			const who = i === SAMPLES_PER_COMPILE - 1 ? COOKIE_B : COOKIE_A;
			expect(
				noteEdgeRender(
					key,
					PATH,
					page(from + i),
					Date.now(),
					who,
					false,
					{},
					undefined,
					false
				)
			).toBeUndefined();
		}
	};

	it('refuses a page whose variation nothing recognises, and gives up after a bound', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		for (let attempt = 0; attempt < PLAN_COMPILE_ATTEMPTS; attempt++) {
			feedOneCompile(key, opaquePage, attempt * 10);
			expect(lookupEdgePlan(key)).toBeUndefined();
		}
		expect(edgePlanStats().plans).toBe(0);
		expect(edgePlanRefused(key)).toBe(true);
		// spent: the samples are not even kept now, so nothing can compile under this key again
		feedOneCompile(key, staticPage, 100);
		expect(edgePlanStats().plans).toBe(0);
	});

	it('lets a spent key try again once the proof window has passed', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		for (let attempt = 0; attempt < PLAN_COMPILE_ATTEMPTS; attempt++) {
			feedOneCompile(key, opaquePage, attempt * 10);
		}
		// read after the feeding, because the refusal is stamped with the clock the feed ran on; a
		// slow runner that spent a millisecond in the loop kept the key refused past `now + TTL + 1`
		const now = Date.now();
		expect(edgePlanRefused(key, now)).toBe(true);
		expect(edgePlanRefused(key, now + PLAN_TTL_MS + 1)).toBe(false);
		const later = now + PLAN_TTL_MS + 1;
		expect(noteEdgeRender(key, PATH, staticPage(0), later, COOKIE_A)).toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A)).toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_B)).not.toBeUndefined();
		expect(edgePlanStats().plans).toBe(1);
	});

	it('lets a page recover from a refusal one unlucky pair produced', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		// one bad pair, which is all a ticking timestamp or a queued message costs
		feedOneCompile(key, opaquePage, 0);
		expect(edgePlanRefused(key)).toBe(false);
		// and the page compiles on the next attempt rather than paying a render for the rest of
		// the generation
		expect(noteEdgeRender(key, PATH, staticPage(0), Date.now(), COOKIE_A)).toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_A)).toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_B)).not.toBeUndefined();
		expect(edgePlanStats().plans).toBe(1);
	});

	it('records nothing more once a plan is held', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		noteEdgeRender(key, PATH, staticPage(0), Date.now(), COOKIE_A);
		noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_A);
		expect(noteEdgeRender(key, PATH, staticPage(1), Date.now(), COOKIE_B)).not.toBeUndefined();
		expect(noteEdgeRender(key, PATH, staticPage(2), Date.now(), COOKIE_A)).toBeUndefined();
		expect(runEdgePlan(lookupEdgePlan(key) as RenderPlan)).toBe(staticPage(1));
	});

	it('consults the cold-isolate tier at most once per key', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(shouldCheckKv(key)).toBe(true);
		expect(shouldCheckKv(key)).toBe(false);
	});

	it('evicts the oldest key rather than growing without bound', () => {
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		const first = edgePlanKey(SITE, ROLES, '/p0');
		for (let i = 0; i <= EDGE_PLAN_ENTRIES; i++) {
			storeEdgePlan(edgePlanKey(SITE, ROLES, `/p${i}`), plan);
		}
		expect(edgePlanStats().entries).toBeLessThanOrEqual(EDGE_PLAN_ENTRIES);
		expect(lookupEdgePlan(first)).toBeUndefined();
	});
});

/**
 * The fallback for a site that can never produce a second witness.
 *
 * A shared plan needs two different sessions of a role set to agree. A site with one editor has one
 * session, so the tier was absent exactly where the object hop is least amortised. The private key
 * names the session, which is why dropping the two-witness requirement under it removes no proof --
 * and every other refusal still runs.
 */
describe("the session's csrf token", () => {
	beforeEach(() => resetEdgePlans());

	it('is remembered per session and forgotten once the trust window passes', () => {
		expect(believedCsrf(COOKIE_A, 0)).toBeUndefined();
		rememberCsrf(COOKIE_A, 'tok-a', 1_000);
		rememberCsrf('', 'tok-x', 1_000);
		rememberCsrf(COOKIE_B, undefined, 1_000);
		expect(believedCsrf(COOKIE_A, 1_000 + ROLE_TRUST_MS - 1)).toBe('tok-a');
		expect(believedCsrf(COOKIE_A, 1_000 + ROLE_TRUST_MS)).toBeUndefined();
		expect(believedCsrf(COOKIE_B, 1_000)).toBeUndefined();
		expect(believedCsrf('', 1_000)).toBeUndefined();
	});
});

describe('the private fallback', () => {
	beforeEach(() => resetEdgePlans());

	const shared = edgePlanKey(SITE, ROLES, PATH);
	const mine = privatePlanKey(shared, COOKIE_A);

	/** three renders from ONE session, which is all a single-editor site ever produces */
	const soloRenders = (key: string, page = staticPage(1), owned = true) => {
		noteEdgeRender(key, PATH, staticPage(0), Date.now(), COOKIE_A, owned);
		noteEdgeRender(key, PATH, page, Date.now(), COOKIE_A, owned);
		return noteEdgeRender(key, PATH, page, Date.now(), COOKIE_A, owned);
	};

	it('compiles from one session where the shared key refuses to', () => {
		expect(soloRenders(shared, staticPage(1), false)).toBeUndefined();
		expect(lookupEdgePlan(shared, Date.now(), COOKIE_A)).toBeUndefined();

		expect(soloRenders(mine)).toBeUndefined();
		const held = lookupEdgePlan(mine, Date.now(), COOKIE_A);
		expect(held).not.toBeUndefined();
		expect(runEdgePlan(held as RenderPlan)).toBe(staticPage(1));
	});

	it('is unreachable by any other session', () => {
		soloRenders(mine);
		// the key carries the cookie, so a second session cannot construct it; and the per-session
		// agreement refuses it even when handed the key directly
		expect(privatePlanKey(shared, COOKIE_B)).not.toBe(mine);
		expect(lookupEdgePlan(mine, Date.now(), COOKIE_B)).toBeUndefined();
	});

	it('is never mirrored to KV', async () => {
		const kv = fakeKv();
		expect(soloRenders(mine)).toBeUndefined();
		// `noteEdgeRender` returning null is what the caller keys the mirror off, so a private plan
		// cannot reach a listable namespace even by mistake
		expect(kv.map.size).toBe(0);
		expect(await readEdgePlan(kv.env, SITE, 1, ROLES, PATH)).toBeUndefined();
	});

	it('keeps every refusal the shared key applies', () => {
		// an unnamed varying region is the one the two-witness rule was NOT what caught
		for (let i = 0; i < SAMPLES_PER_COMPILE; i++) {
			noteEdgeRender(
				mine,
				PATH,
				opaquePage(i),
				Date.now(),
				COOKIE_A,
				true,
				{},
				undefined,
				false
			);
		}
		expect(lookupEdgePlan(mine, Date.now(), COOKIE_A)).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
	});

	it('a write spends the session agreement so the next render carries the message', () => {
		soloRenders(mine);
		expect(lookupEdgePlan(mine, Date.now(), COOKIE_A)).not.toBeUndefined();
		forgetWitness(COOKIE_A);
		expect(lookupEdgePlan(mine, Date.now(), COOKIE_A)).toBeUndefined();
	});

	it('a write leaves a shared plan serving everybody else', () => {
		noteEdgeRender(shared, PATH, staticPage(0), Date.now(), COOKIE_A);
		noteEdgeRender(shared, PATH, staticPage(1), Date.now(), COOKIE_A);
		expect(
			noteEdgeRender(shared, PATH, staticPage(1), Date.now(), COOKIE_B)
		).not.toBeUndefined();
		forgetWitness(COOKIE_A);
		expect(lookupEdgePlan(shared, Date.now(), COOKIE_A)).toBeUndefined();
		expect(lookupEdgePlan(shared, Date.now(), COOKIE_B)).not.toBeUndefined();
	});

	it('gives up its entry before a shared plan does', () => {
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		const keep = edgePlanKey(SITE, ROLES, '/kept');
		storeEdgePlan(keep, plan);
		for (let i = 0; i <= EDGE_PLAN_ENTRIES; i++) {
			storeEdgePlan(privatePlanKey(keep, `session-${i}`), plan, Date.now(), true);
		}
		expect(edgePlanStats().entries).toBeLessThanOrEqual(EDGE_PLAN_ENTRIES);
		// insertion order alone would have dropped this first, and it is the one serving a role set
		expect(lookupEdgePlan(keep)).not.toBeUndefined();
	});

	it('reports whether any plan is serving, which is what gates the private compile', () => {
		expect(hasEdgePlan(shared)).toBe(false);
		noteEdgeRender(shared, PATH, staticPage(0), Date.now(), COOKIE_A);
		noteEdgeRender(shared, PATH, staticPage(1), Date.now(), COOKIE_A);
		noteEdgeRender(shared, PATH, staticPage(1), Date.now(), COOKIE_B);
		expect(hasEdgePlan(shared)).toBe(true);
		expect(hasEdgePlan(shared, Date.now() + PLAN_TTL_MS + 1)).toBe(false);
	});
});

/**
 * The bound on how long a session Drupal has ENDED keeps being answered from a plan.
 *
 * The key proves the caller held the cookie, and nothing more: a logout, an expiry or a blocked
 * account all leave a client sending a cookie the plan was compiled under. This is what makes that
 * bounded, so it is a security parameter rather than a freshness one.
 */
describe('the proof expires and is renewed against a live render', () => {
	beforeEach(() => resetEdgePlans());

	const at = 1_000_000;
	const compiled = (key: string, page = staticPage(1), now = at) => {
		noteEdgeRender(key, PATH, staticPage(0), now, COOKIE_A);
		noteEdgeRender(key, PATH, page, now, COOKIE_A);
		return noteEdgeRender(key, PATH, page, now, COOKIE_B);
	};

	it('stops serving a plan nothing has re-proved', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(compiled(key)).not.toBeUndefined();
		expect(lookupEdgePlan(key, at + PLAN_TTL_MS - 1)).not.toBeUndefined();
		expect(lookupEdgePlan(key, at + PLAN_TTL_MS)).toBeUndefined();
	});

	it('renews on ONE render that agrees, rather than recompiling from three', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		const later = at + PLAN_TTL_MS;
		// the render the visitor paid for when the plan stopped serving
		expect(noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A)).toBeUndefined();
		expect(lookupEdgePlan(key, later)).not.toBeUndefined();
		expect(lookupEdgePlan(key, later + PLAN_TTL_MS - 1)).not.toBeUndefined();
	});

	/**
	 * A dead session renders as somebody else, and that is what the re-proof catches.
	 *
	 * The login form Drupal answers an ended session with shares no structure with the page the plan
	 * holds, so the re-diff finds a region it cannot name and the plan goes.
	 */
	it('drops a plan the live render no longer agrees with', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		const later = at + PLAN_TTL_MS;
		expect(
			noteEdgeRender(key, PATH, '<html><body>Log in</body></html>', later, COOKIE_A)
		).toBeUndefined();
		expect(lookupEdgePlan(key, later)).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
		// and it starts sampling again rather than latching
		noteEdgeRender(key, PATH, staticPage(2), later, COOKIE_A);
		expect(noteEdgeRender(key, PATH, staticPage(2), later, COOKIE_B)).not.toBeUndefined();
	});

	it('spends nothing on a render that arrives while the proof still holds', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		// a render inside the window is not a re-proof and must not extend the window either
		expect(noteEdgeRender(key, PATH, staticPage(1), at + 1, COOKIE_A)).toBeUndefined();
		expect(lookupEdgePlan(key, at + PLAN_TTL_MS)).toBeUndefined();
	});

	it("does not carry one session's agreement into a window another session proved", () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		const later = at + PLAN_TTL_MS;
		noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_B);
		expect(lookupEdgePlan(key, later + 1, COOKIE_B)).not.toBeUndefined();
		expect(lookupEdgePlan(key, later + 1, COOKIE_A)).toBeUndefined();
	});
});

describe('the cold-isolate tier', () => {
	beforeEach(() => resetEdgePlans());

	it('round trips a plan through KV under the hashed key', async () => {
		const { env, map } = fakeKv();
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		expect(await writeEdgePlan(env, SITE, 5, ROLES, PATH, plan)).toBe(true);
		expect(map.size).toBe(1);
		const back = await readEdgePlan(env, SITE, 5, ROLES, PATH);
		expect(back).not.toBeUndefined();
		expect(runEdgePlan(back as RenderPlan)).toBe(staticPage());
	});

	/**
	 * A read that has not answered inside the deadline must not be waited on.
	 *
	 * Measured on a deployed paid worker, n=20 per arm: the first read of a key a colo has not seen
	 * costs 46-140 ms whether the key exists or not, and a plan key for a session and path nobody has
	 * compiled is new by construction. Unbounded, this tier put 78 ms at the median in front of a
	 * 12 ms object hop on the first visit to every page.
	 */
	it('gives up on a read slower than the hop it replaces', async () => {
		const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
		const t = Date.now();
		expect(await withDeadline(slow, 8)).toBeUndefined();
		expect(Date.now() - t).toBeLessThan(150);
		// and a read inside the deadline still answers
		expect(await withDeadline(Promise.resolve('quick'), 8)).toBe('quick');
	});

	it('warms the isolate from a read that arrived late, so the next request has it', async () => {
		const { env } = fakeKv();
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		await writeEdgePlan(env, SITE, 5, COOKIE_A, PATH, plan);
		const key = edgePlanKey(SITE, COOKIE_A, PATH);
		const slow = { ...env, PAGE_KV: { ...env.PAGE_KV } } as EdgePlanEnv;
		const inner = env.PAGE_KV as NonNullable<EdgePlanEnv['PAGE_KV']>;
		// a colo that has never seen this key: measured at 46-140 ms, so it loses the race
		(slow.PAGE_KV as { get: unknown }).get = (k: string, t: 'text') =>
			new Promise((resolve) => setTimeout(() => resolve(inner.get(k, t)), 60));
		const read = readEdgePlan(slow, SITE, 5, COOKIE_A, PATH);
		expect(await withDeadline(read, 8)).toBeUndefined();
		const late = await read;
		expect(late).not.toBeUndefined();
		storeEdgePlan(key, late as RenderPlan);
		expect(lookupEdgePlan(key)).not.toBeUndefined();
	});

	it('answers null for another session, another generation and a missing binding', async () => {
		const { env } = fakeKv();
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		await writeEdgePlan(env, SITE, 5, COOKIE_A, PATH, plan);
		expect(await readEdgePlan(env, SITE, 5, COOKIE_B, PATH)).toBeUndefined();
		expect(await readEdgePlan(env, SITE, 6, COOKIE_A, PATH)).toBeUndefined();
	});

	it('re-proves a record on the way in, because a stored plan is input', async () => {
		const { env, map } = fakeKv();
		const fingerprint = await cookieFingerprint(COOKIE_A);
		const key = edgePlanKvKey(SITE, 5, fingerprint, PATH);
		// a slot with no generator: the object refuses to serve one and so must this
		map.set(
			key,
			JSON.stringify({
				path: PATH,
				ops: [
					['t', '<html>'],
					['s', 'slot0']
				],
				slots: { slot0: { kind: 'unknown', bytes: 4 } },
				sample: { slot0: 'aaaa' },
				sampleB: { slot0: 'bbbb' }
			})
		);
		expect(await readEdgePlan(env, SITE, 5, COOKIE_A, PATH)).toBeUndefined();

		map.set(key, 'not json at all');
		expect(await readEdgePlan(env, SITE, 5, COOKIE_A, PATH)).toBeUndefined();
	});
});

/**
 * `/user` is a 302 to `/user/<uid>` and was the only profile the tier structurally could not serve.
 * What is asserted is the round trip and the two refusals that keep it per-session: a body that is
 * not a redirect plan must not be read as one, and two sessions redirecting to different uids must
 * not compile a SHARED plan.
 */
describe('a redirect as a plan', () => {
	beforeEach(() => resetEdgePlans());

	it('round-trips the status and the target', () => {
		expect(readRedirectPlan(redirectPlanBody(302, '/user/1'))).toEqual({
			status: 302,
			location: '/user/1'
		});
		expect(readRedirectPlan(redirectPlanBody(308, 'https://example.com/a?b=c#d'))).toEqual({
			status: 308,
			location: 'https://example.com/a?b=c#d'
		});
	});

	it('reads an ordinary page as a page, whatever it contains', () => {
		expect(readRedirectPlan(staticPage(0))).toBeUndefined();
		expect(readRedirectPlan('')).toBeUndefined();
		// the shape without the marker, which a page could otherwise produce by accident
		expect(readRedirectPlan('302\n/user/1')).toBeUndefined();
	});

	it('refuses a status that carries no target and a target that is empty', () => {
		expect(isRedirectStatus(304)).toBe(false);
		expect(isRedirectStatus(200)).toBe(false);
		expect(readRedirectPlan(redirectPlanBody(302, ''))).toBeUndefined();
	});

	it('is eligible when it has a Location and refused when it does not', () => {
		const base = {
			method: 'GET',
			doCache: 'RENDER',
			contentType: undefined,
			setCookie: [] as string[],
			personalised: true,
			generation: 1,
			cookie: COOKIE_A
		};
		expect(planEligibility({ ...base, status: 302, location: '/user/1' }).ok).toBe(true);
		expect(planEligibility({ ...base, status: 302, location: undefined })).toEqual({
			ok: false,
			reason: 'skip:302'
		});
		// and an ordinary 200 still has to be HTML
		expect(planEligibility({ ...base, status: 200, location: undefined })).toEqual({
			ok: false,
			reason: 'skip:not-html'
		});
	});

	it('compiles for one session and serves that session its own target', () => {
		const key = privatePlanKey(edgePlanKey(SITE, ROLES, '/user'), COOKIE_A);
		const body = redirectPlanBody(302, '/user/1');
		for (let i = 0; i < SAMPLES_PER_COMPILE; i++) {
			noteEdgeRender(key, '/user', body, Date.now(), COOKIE_A, true, {}, undefined, false);
		}
		const plan = lookupEdgePlan(key, Date.now(), COOKIE_A);
		expect(plan).not.toBeUndefined();
		expect(readRedirectPlan(runEdgePlan(plan as RenderPlan) as string)).toEqual({
			status: 302,
			location: '/user/1'
		});
	});

	it('refuses a SHARED plan when two sessions redirect to different users', () => {
		const key = edgePlanKey(SITE, ROLES, '/user');
		noteEdgeRender(key, '/user', redirectPlanBody(302, '/user/1'), Date.now(), COOKIE_A);
		noteEdgeRender(key, '/user', redirectPlanBody(302, '/user/1'), Date.now(), COOKIE_A);
		// the second session's target differs, which is the whole hazard; the compiler must name it
		// an unknown region and decline rather than send one user to the other's account
		noteEdgeRender(key, '/user', redirectPlanBody(302, '/user/2'), Date.now(), COOKIE_B);
		expect(lookupEdgePlan(key, Date.now(), COOKIE_B)).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
	});
});

describe('module-set headers on a plan', () => {
	beforeEach(() => resetEdgePlans());

	const at = 1_000_000;
	const FRAME = { 'x-frame-options': 'DENY' };
	const POLICY = { 'content-security-policy': "object-src 'none'" };

	/** three renders, the last from a second session, each carrying the headers given */
	const compiledWith = (key: string, first: Record<string, string>, second = first) => {
		noteEdgeRender(key, PATH, staticPage(0), at, COOKIE_A, false, first);
		noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_A, false, first);
		return noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_B, false, second);
	};

	it('keeps the headers two witnesses agree on, and replays them from the stored plan', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const plan = compiledWith(key, { ...FRAME, ...POLICY });
		expect(plan?.headers).toEqual({ ...FRAME, ...POLICY });
		expect(lookupEdgePlan(key, at, COOKIE_A)?.headers).toEqual({ ...FRAME, ...POLICY });
	});

	it('stores no headers field for a page that carried none', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const plan = compiledWith(key, {});
		expect(plan).not.toBeUndefined();
		expect(plan).not.toHaveProperty('headers');
	});

	it('refuses to compile when the two witnesses disagree on a header', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(compiledWith(key, FRAME, { 'x-frame-options': 'SAMEORIGIN' })).toBeUndefined();
		expect(lookupEdgePlan(key, at, COOKIE_B)).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
	});

	it('refuses when only one witness carried a header', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(compiledWith(key, FRAME, {})).toBeUndefined();
		expect(edgePlanStats().plans).toBe(0);
	});

	it('counts a header disagreement as a refusal, so the key gives up after the bound', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		for (let i = 0; i < PLAN_COMPILE_ATTEMPTS; i++) {
			compiledWith(key, FRAME, { 'x-frame-options': 'SAMEORIGIN' });
		}
		expect(edgePlanRefused(key, at)).toBe(true);
	});

	it('drops a plan when a live render carries other headers, and recompiles with them', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiledWith(key, FRAME);
		const later = at + PLAN_TTL_MS;
		const changed = { 'x-frame-options': 'SAMEORIGIN' };
		expect(
			noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A, false, changed)
		).toBeUndefined();
		expect(lookupEdgePlan(key, later)).toBeUndefined();
		noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A, false, changed);
		const plan = noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_B, false, changed);
		expect(plan?.headers).toEqual(changed);
	});

	it('renews on a live render whose headers match', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiledWith(key, FRAME);
		const later = at + PLAN_TTL_MS;
		expect(
			noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A, false, FRAME)
		).toBeUndefined();
		expect(lookupEdgePlan(key, later)?.headers).toEqual(FRAME);
	});

	it('replaces a plan stored before headers existed once a render carries them', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		storeEdgePlan(key, compilePlan(staticPage(1), staticPage(1), PATH), at);
		const later = at + PLAN_TTL_MS;
		expect(
			noteEdgeRender(key, PATH, staticPage(1), later, COOKIE_A, false, FRAME)
		).toBeUndefined();
		expect(lookupEdgePlan(key, later)).toBeUndefined();
	});

	it('round trips the headers through KV', async () => {
		const { env } = fakeKv();
		const headers = { ...FRAME, ...POLICY };
		const plan = { ...compilePlan(staticPage(), staticPage(), PATH), headers };
		await writeEdgePlan(env, SITE, 5, ROLES, PATH, plan);
		expect((await readEdgePlan(env, SITE, 5, ROLES, PATH))?.headers).toEqual(headers);
	});

	it('reads a plan record that has no headers as a plan with none', async () => {
		const { env } = fakeKv();
		await writeEdgePlan(
			env,
			SITE,
			5,
			ROLES,
			PATH,
			compilePlan(staticPage(), staticPage(), PATH)
		);
		const back = await readEdgePlan(env, SITE, 5, ROLES, PATH);
		expect(back).not.toBeUndefined();
		expect(back).not.toHaveProperty('headers');
	});

	it('runs a hostile KV record through the header boundary', async () => {
		const { env, map } = fakeKv();
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		const hostile = {
			...plan,
			headers: {
				'x-frame-options': 'DENY',
				'set-cookie': 'SESS=stolen',
				location: 'https://evil.test/',
				'x-cfw-cache': 'PLAN',
				'content-security-policy': 'default-src *\r\nset-cookie: a=b',
				'permissions-policy': 'camera=()☃',
				'referrer-policy': 7
			}
		};
		const key = edgePlanKvKey(SITE, 5, await cookieFingerprint(ROLES), PATH);
		map.set(key, JSON.stringify(hostile));
		const back = await readEdgePlan(env, SITE, 5, ROLES, PATH);
		expect(back?.headers).toEqual({ 'x-frame-options': 'DENY' });
	});

	it('drops a headers field that is not a record', async () => {
		const { env, map } = fakeKv();
		const plan = compilePlan(staticPage(), staticPage(), PATH);
		const key = edgePlanKvKey(SITE, 5, await cookieFingerprint(ROLES), PATH);
		for (const headers of ['x-frame-options: DENY', ['x-frame-options'], 7, null]) {
			map.set(key, JSON.stringify({ ...plan, headers }));
			const back = await readEdgePlan(env, SITE, 5, ROLES, PATH);
			expect(back).not.toBeUndefined();
			expect(back).not.toHaveProperty('headers');
		}
	});
});

/**
 * The session-constant tokens are substituted per visitor, from that visitor's own renders only.
 *
 * A token is believed once the same session has shown the same value twice, and a value that changes
 * between two renders of one session is never believed. The map is keyed by the raw cookie, so the
 * shared role-set plan can never be filled with another session's value.
 */
describe("the session's own tokens", () => {
	beforeEach(() => resetEdgePlans());

	const CTX = 'form:edit-x';
	const CTX_CRON = 'run-cron:/admin/modules';
	const COOKIE_C = `${SESSION_NAME}=charlie-session-value`;
	// constant lines between the two tokens: the splitter aligns on them, as it does on a real page
	const page = (form: string, cron: string) =>
		`<html>\n<body>\n${'x'.repeat(200)}\n<input data-drupal-selector="edit-x-form-token" type="hidden" ` +
		`name="form_token" value="${form}"/>\n${'y'.repeat(200)}\n<a href="/admin/reports/status/run-cron` +
		`?destination=/admin/modules&amp;token=${cron}">run</a>\n${'z'.repeat(200)}\n</body>\n</html>`;

	it('believes a token only once its own session has shown it twice', () => {
		const a = { [CTX]: randomBuildToken() };
		rememberSessionTokens(COOKIE_A, a, 1_000);
		expect(believedSessionTokens(COOKIE_A, 1_000)).toEqual({});
		rememberSessionTokens(COOKIE_A, a, 2_000);
		expect(believedSessionTokens(COOKIE_A, 2_000)).toEqual(a);
	});

	it('never believes a token that changed between two renders of one session', () => {
		rememberSessionTokens(COOKIE_A, { [CTX]: randomBuildToken() }, 1_000);
		const changed = { [CTX]: randomBuildToken() };
		rememberSessionTokens(COOKIE_A, changed, 1_500);
		rememberSessionTokens(COOKIE_A, changed, 2_000);
		expect(believedSessionTokens(COOKIE_A, 2_000)).toEqual({});
	});

	it('never hands one session the tokens another session was shown', () => {
		const a = { [CTX]: randomBuildToken(), [CTX_CRON]: randomBuildToken() };
		const b = { [CTX]: randomBuildToken(), [CTX_CRON]: randomBuildToken() };
		for (const at of [1_000, 1_100]) {
			rememberSessionTokens(COOKIE_A, a, at);
			rememberSessionTokens(COOKIE_B, b, at);
		}
		expect(believedSessionTokens(COOKIE_A, 1_100)).toEqual(a);
		expect(believedSessionTokens(COOKIE_B, 1_100)).toEqual(b);
	});

	it('serves a shared plan only with the requesting session own values', () => {
		const a = { [CTX]: randomBuildToken(), [CTX_CRON]: randomBuildToken() };
		const b = { [CTX]: randomBuildToken(), [CTX_CRON]: randomBuildToken() };
		const plan = compilePlan(page(a[CTX]!, a[CTX_CRON]!), page(b[CTX]!, b[CTX_CRON]!), PATH);
		expect(unservableSlots(plan)).toEqual([]);
		for (const at of [1_000, 1_100]) {
			rememberSessionTokens(COOKIE_A, a, at);
			rememberSessionTokens(COOKIE_B, b, at);
		}
		const served = runEdgePlan(plan, { session: believedSessionTokens(COOKIE_A, 1_100) });
		expect(served).toBe(page(a[CTX]!, a[CTX_CRON]!));
		expect(served).not.toContain(b[CTX]);
	});

	it('refuses a third session that has never been rendered', () => {
		const a = { [CTX]: randomBuildToken(), [CTX_CRON]: randomBuildToken() };
		const plan = compilePlan(
			page(a[CTX]!, a[CTX_CRON]!),
			page(randomBuildToken(), randomBuildToken()),
			PATH
		);
		for (const at of [1_000, 1_100]) rememberSessionTokens(COOKIE_A, a, at);
		expect(believedSessionTokens(COOKIE_C, 1_100)).toEqual({});
		expect(
			runEdgePlan(plan, { session: believedSessionTokens(COOKIE_C, 1_100) })
		).toBeUndefined();
	});

	it('forgets a session on a write, on a rotated cookie, and once the trust window passes', () => {
		const a = { [CTX]: randomBuildToken() };
		const rotated = `${SESSION_NAME}=rotated-value; path=/`;
		rememberSessionTokens(COOKIE_A, a, 1_000);
		rememberSessionTokens(COOKIE_A, a, 1_100);
		rememberSessionTokens(COOKIE_B, a, 1_000);
		rememberSessionTokens(COOKIE_B, a, 1_100);

		forgetIfRotated(COOKIE_B, [`${SESSION_NAME}=bravo-session-value; path=/`]);
		expect(believedSessionTokens(COOKIE_B, 1_100)).toEqual(a);

		forgetIfRotated(COOKIE_B, [rotated]);
		expect(believedSessionTokens(COOKIE_B, 1_100)).toEqual({});

		forgetWitness(COOKIE_A);
		expect(believedSessionTokens(COOKIE_A, 1_100)).toEqual({});

		rememberSessionTokens(COOKIE_A, a, 5_000);
		rememberSessionTokens(COOKIE_A, a, 5_100);
		expect(believedSessionTokens(COOKIE_A, 5_100 + ROLE_TRUST_MS)).toEqual({});
	});
});

describe('the fence drop counter', () => {
	beforeEach(() => resetEdgePlans());

	const at = 2_000_000;
	const fence = { site: SITE, gen: 7, tags: ['node_list'] };
	const compiled = (key: string) => {
		noteEdgeRender(key, PATH, staticPage(0), at, COOKIE_A, false, {}, fence);
		noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_A, false, {}, fence);
		return noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_B, false, {}, fence);
	};

	it('counts a plan a tag change drops, by request path', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		expect(compiled(key)).not.toBeUndefined();
		rememberTagDeltas(SITE, [[8, ['node_list']]]);
		expect(lookupEdgePlan(key, at + 1, COOKIE_A, 8)).toBeUndefined();
		expect(edgePlanFenceDrops()).toEqual({ [PATH]: 1 });
	});

	it('does not count a generation it holds no delta for, which is the generation rule', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		expect(lookupEdgePlan(key, at + 1, COOKIE_A, 8)).toBeUndefined();
		expect(edgePlanFenceDrops()).toEqual({});
	});

	it('counts a site-wide flush', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		rememberTagDeltas(SITE, [[8, null]]);
		expect(lookupEdgePlan(key, at + 1, COOKIE_A, 8)).toBeUndefined();
		expect(edgePlanFenceDrops()).toEqual({ [PATH]: 1 });
	});

	it('counts a private plan against the path it was compiled for', () => {
		const key = privatePlanKey(edgePlanKey(SITE, ROLES, PATH), COOKIE_A);
		storeEdgePlan(key, compilePlan(staticPage(0), staticPage(1), PATH), at, true, fence);
		rememberTagDeltas(SITE, [[8, ['node_list']]]);
		expect(lookupEdgePlan(key, at + 1, undefined, 8)).toBeUndefined();
		expect(edgePlanFenceDrops()).toEqual({ [PATH]: 1 });
	});
});

describe('a plan and the identity it was proven at', () => {
	beforeEach(() => resetEdgePlans());

	const at = 3_000_000;
	const later = at + PLAN_TTL_MS;
	const fence = { site: SITE, gen: 7, tags: ['node_list'], identity: 3 };
	const compiled = (key: string) => {
		noteEdgeRender(key, PATH, staticPage(0), at, COOKIE_A, false, {}, fence);
		noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_A, false, {}, fence);
		return noteEdgeRender(key, PATH, staticPage(1), at, COOKIE_B, false, {}, fence);
	};

	it('a re-proof at a newer identity ends the other session agreement inside the new window', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			later,
			COOKIE_B,
			false,
			{},
			{
				...fence,
				identity: 4
			}
		);
		expect(lookupEdgePlan(key, later + 1, COOKIE_A)).toBeUndefined();
		expect(lookupEdgePlan(key, later + 1, COOKIE_B)).not.toBeUndefined();
	});

	it('a render at an older identity proves nothing and does not move the plan back', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		compiled(key);
		noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			later,
			COOKIE_B,
			false,
			{},
			{
				...fence,
				identity: 4
			}
		);
		noteEdgeRender(key, PATH, staticPage(1), later + 1, COOKIE_A, false, {}, fence);
		expect(lookupEdgePlan(key, later + 1, COOKIE_A)).toBeUndefined();
		expect(lookupEdgePlan(key, later + 1, COOKIE_B)).not.toBeUndefined();
	});

	it('samples taken under two identities never compile into one plan', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			at,
			COOKIE_A,
			false,
			{},
			{
				...fence,
				identity: 1
			}
		);
		noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			at,
			COOKIE_A,
			false,
			{},
			{
				...fence,
				identity: 1
			}
		);
		noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			at,
			COOKIE_B,
			false,
			{},
			{
				...fence,
				identity: 2
			}
		);
		expect(hasEdgePlan(key, at)).toBe(false);
	});

	it('reads the identity header only as a whole number', () => {
		expect(identityHeader('12')).toBe(12);
		expect(identityHeader(null)).toBeUndefined();
		expect(identityHeader('x')).toBeUndefined();
		expect(identityHeader('-1')).toBeUndefined();
	});

	it('reads only the reply fields, so a secret sent with them is never copied', () => {
		const parsed = parseRenewalReply({
			identity: 3,
			generation: 7,
			deltas: [],
			private_key: 'site-secret',
			hash_salt: 'salt'
		});
		expect(parsed).toEqual({ identity: 3, generation: 7, deltas: [] });
		expect(JSON.stringify(parsed)).not.toMatch(/private_key|hash_salt|site-secret|salt/);
	});

	it('answers undefined for a reply it cannot read, so the caller renders live', () => {
		expect(parseRenewalReply(null)).toBeUndefined();
		expect(parseRenewalReply({ identity: 'x', generation: 7 })).toBeUndefined();
		expect(parseRenewalReply({ identity: 3 })).toBeUndefined();
	});
});

describe('the new slot rules reach a private key only', () => {
	beforeEach(() => resetEdgePlans());

	const now = Date.now();
	const linked = (t: string) =>
		`<html><body><a href="/admin/flush/css-js?token=${t}">Flush</a><p>static</p></body></html>`;
	const status = (n: number) => `<html><body><p>Last run ${n} minutes ago</p></body></html>`;
	const greeting = (name: string) => `<html><body><p>Hello ${name}</p></body></html>`;
	const token = (c: string) => c.repeat(43);

	it('a link token compiles on a private key and is refused on a shared one', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const pkey = privatePlanKey(key, COOKIE_A);
		noteEdgeRender(key, PATH, linked(token('a')), now, COOKIE_A, false, {}, undefined, false);
		noteEdgeRender(key, PATH, linked(token('b')), now, COOKIE_B, false, {}, undefined, false);
		noteEdgeRender(key, PATH, linked(token('c')), now, COOKIE_A, false, {}, undefined, false);
		expect(hasEdgePlan(key, now)).toBe(false);

		noteEdgeRender(pkey, PATH, linked(token('a')), now, COOKIE_A, true, {}, undefined, false);
		noteEdgeRender(pkey, PATH, linked(token('b')), now, COOKIE_A, true, {}, undefined, false);
		expect(hasEdgePlan(pkey, now)).toBe(true);
	});

	it('a shared key still compiles a page with no new slot', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		noteEdgeRender(key, PATH, staticPage(1), now, COOKIE_A, false, {}, undefined, false);
		const plan = noteEdgeRender(
			key,
			PATH,
			staticPage(1),
			now,
			COOKIE_B,
			false,
			{},
			undefined,
			false
		);
		expect(plan).not.toBeUndefined();
	});

	it('a changing count compiles on a private key and is refused on a shared one', () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		const pkey = privatePlanKey(key, COOKIE_A);
		noteEdgeRender(key, PATH, status(2), now, COOKIE_A, false, {}, undefined, false);
		noteEdgeRender(key, PATH, status(5), now, COOKIE_B, false, {}, undefined, false);
		noteEdgeRender(key, PATH, status(7), now, COOKIE_A, false, {}, undefined, false);
		expect(hasEdgePlan(key, now)).toBe(false);

		noteEdgeRender(pkey, PATH, status(2), now, COOKIE_A, true, {}, undefined, false);
		noteEdgeRender(pkey, PATH, status(5), now, COOKIE_A, true, {}, undefined, false);
		expect(hasEdgePlan(pkey, now)).toBe(true);
	});

	it("one user's short name is refused on a shared key, whatever its shape", () => {
		const key = edgePlanKey(SITE, ROLES, PATH);
		noteEdgeRender(key, PATH, greeting('alice'), now, COOKIE_A, false, {}, undefined, false);
		noteEdgeRender(key, PATH, greeting('carol'), now, COOKIE_B, false, {}, undefined, false);
		noteEdgeRender(key, PATH, greeting('alice'), now, COOKIE_A, false, {}, undefined, false);
		expect(hasEdgePlan(key, now)).toBe(false);
	});
});

describe('volatile text on a private plan', () => {
	beforeEach(() => resetEdgePlans());

	const filler = '<div>a constant line of markup</div>\n'.repeat(20);
	const page = (minutes: number) =>
		`<html><body>\n<p>Last run <em>${minutes}</em> minutes ago</p>\n${filler}</body></html>`;
	const served = (key: string, now: number) => {
		const plan = lookupEdgePlan(key, now, COOKIE_A);
		return plan && runEdgePlan(plan, { volatile: volatileSamples(plan) });
	};

	it('serves the latest render, and a re-proof refreshes it', () => {
		const key = privatePlanKey(edgePlanKey(SITE, ROLES, PATH), COOKIE_A);
		const at = 1_000_000;
		for (const minutes of [2, 3, 4]) {
			noteEdgeRender(key, PATH, page(minutes), at, COOKIE_A, true);
		}
		expect(served(key, at)).toBe(page(4));
		const later = at + PLAN_TTL_MS;
		noteEdgeRender(key, PATH, page(9), later, COOKIE_A, true);
		expect(served(key, later)).toBe(page(9));
	});
});
