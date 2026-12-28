import { describe, expect, it } from 'vitest';
import {
	judgeRenders,
	linkCrawl,
	parsePrerenderRequest,
	prerenderAction,
	prerenderOn,
	type PrerenderEnv
} from '../../../src/do/prerender-lane';
import type { PrerenderReply, PrerenderResult } from '../../../src/ops/prerender/types';
import type { SitePhpDurableObject } from '../../../src/site-do';
import type { FrontContext, SiteWorkerEnv } from '../../../src/site/types';

const SITE = 'example.test';
const ORIGIN = `https://${SITE}`;
const PATH = '/admin/content';
const ROLES = 'authenticated,editor';
const WITNESS = 'SSESS0123456789abcdef0123456789ab=alpha-session-value';
// the crawl window is per isolate, so each test that reaches it names its own session
const WITNESS_B = 'SSESS0123456789abcdef0123456789ab=bravo-session-value';
const WITNESS_C = 'SSESS0123456789abcdef0123456789ab=charlie-session-value';
const HTML = { 'content-type': 'text/html; charset=UTF-8' };

const page = (n = 1) => `<html><body>${'x'.repeat(200)}<p>page ${n}</p></body></html>`;

function reply(overrides: Partial<PrerenderResult['rendered'][number]['replies'][number]> = {}) {
	return {
		status: 200,
		headers: [['content-type', HTML['content-type']]] as [string, string][],
		body: page(1),
		refused: [],
		...overrides
	};
}

function result(replies: ReturnType<typeof reply>[]): PrerenderResult {
	return {
		rendered: [{ job: { path: PATH, reason: 'link', priority: 0, depth: 0 }, replies }],
		actions: [],
		skipped: []
	};
}

/** a namespace whose lane answers every crawl with `answer`; records each request body */
function laneNamespace(answer: () => Response) {
	const bodies: unknown[] = [];
	const ns = {
		idFromName: (name: string) => name,
		get: () => ({
			fetch: async (_url: string, init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)));
				return answer();
			}
		})
	};
	return { ns: ns as unknown as DurableObjectNamespace, bodies };
}

/** a primary whose copy is already current, so a crawl proceeds */
const currentPrimary = () =>
	({
		idFromName: (name: string) => name,
		get: () => ({
			fetch: async () => Response.json({ state: 'current', copied: 0 })
		})
	}) as unknown as DurableObjectNamespace;

function front(env: PrerenderEnv, pending: Promise<unknown>[]) {
	return {
		env: { SITE: currentPrimary(), ...env } as unknown as SiteWorkerEnv,
		site: SITE,
		path: PATH,
		url: new URL(`${ORIGIN}${PATH}`),
		defer: (p: Promise<unknown> | undefined) => {
			if (p !== undefined) pending.push(p);
		}
	} as Pick<FrontContext, 'env' | 'site' | 'path' | 'url' | 'defer'>;
}

/** a visitor's signed-in answer, carrying the roles the object reported */
const signedIn = () => new Response('ok', { status: 200, headers: { 'x-cfw-roles': ROLES } });

describe('prerender flag and lane binding', () => {
	it('is off unless PRERENDER is 1 and the lane binding exists', () => {
		const { ns } = laneNamespace(() => new Response('x'));
		expect(prerenderOn({})).toBe(false);
		expect(prerenderOn({ PRERENDER: '1' })).toBe(false);
		expect(prerenderOn({ PRERENDER: '0', PRERENDER_LANES: ns })).toBe(false);
		expect(prerenderOn({ PRERENDER: '1', PRERENDER_LANES: ns })).toBe(true);
	});

	it('starts no crawl while the flag is off', () => {
		const { ns, bodies } = laneNamespace(() => new Response('x'));
		const pending: Promise<unknown>[] = [];
		linkCrawl(front({ PRERENDER_LANES: ns }, pending), WITNESS, signedIn(), 7);
		expect(pending).toHaveLength(0);
		expect(bodies).toHaveLength(0);
	});
});

describe('linkCrawl', () => {
	it('enqueues the visitor page with its host, origin, witness and own cache tags on the lane', async () => {
		const { ns, bodies } = laneNamespace(() => Response.json({ ok: true }));
		const pending: Promise<unknown>[] = [];
		const own = '["node:1","node_list"]';
		const res = new Response('ok', {
			headers: { 'x-cfw-roles': ROLES, 'x-cfw-page-tags': own }
		});
		linkCrawl(front({ PRERENDER: '1', PRERENDER_LANES: ns }, pending), WITNESS, res, 7);
		expect(pending).toHaveLength(1);
		await Promise.all(pending);
		expect(bodies).toEqual([
			{ site: SITE, path: PATH, witness: WITNESS, origin: ORIGIN, host: SITE, ownTags: own }
		]);
	});

	it('does not gate on a window: each miss enqueues, and the lane dedupes', async () => {
		const { ns, bodies } = laneNamespace(() => Response.json({ ok: true }));
		const pending: Promise<unknown>[] = [];
		const env = { PRERENDER: '1', PRERENDER_LANES: ns };
		linkCrawl(front(env, pending), WITNESS_B, signedIn(), 7);
		linkCrawl(front(env, pending), WITNESS_B, signedIn(), 7);
		await Promise.all(pending);
		expect(bodies).toHaveLength(2);
	});

	it('enqueues nothing without the roles, witness or generation the plan keys on', () => {
		const { ns, bodies } = laneNamespace(() => Response.json({ ok: true }));
		const pending: Promise<unknown>[] = [];
		const env = { PRERENDER: '1', PRERENDER_LANES: ns };
		linkCrawl(front(env, pending), WITNESS, new Response('ok'), 7);
		linkCrawl(front(env, pending), WITNESS, signedIn(), undefined);
		linkCrawl(front(env, pending), '', signedIn(), 7);
		expect(pending).toHaveLength(0);
		expect(bodies).toHaveLength(0);
	});

	it('does not throw when the lane refuses the enqueue', async () => {
		const { ns } = laneNamespace(() => new Response('{}', { status: 500 }));
		const pending: Promise<unknown>[] = [];
		linkCrawl(
			front({ PRERENDER: '1', PRERENDER_LANES: ns }, pending),
			WITNESS_C,
			signedIn(),
			7
		);
		await expect(Promise.all(pending)).resolves.toBeDefined();
	});
});

describe('judgeRenders', () => {
	const html = '<html><body><p>same</p></body></html>';
	const page = (overrides: Partial<PrerenderReply> = {}) =>
		reply({
			body: html,
			headers: [['content-type', 'text/html; charset=UTF-8']],
			...overrides
		});

	it('keeps a plan when two renders of one session agree', () => {
		const verdict = judgeRenders([page(), page()], PATH, WITNESS);
		expect(verdict.ok).toBe(true);
	});

	it('refuses a render that rotated the session cookie, and accepts one that re-sent it', () => {
		const rotated = page({
			headers: [
				['content-type', 'text/html'],
				['set-cookie', 'SSESS0123456789abcdef0123456789ab=other; path=/']
			]
		});
		expect(judgeRenders([rotated, page()], PATH, WITNESS)).toEqual({
			ok: false,
			reason: 'the render rotated the session'
		});
		const resent = page({
			headers: [
				['content-type', 'text/html'],
				['set-cookie', `${WITNESS}; path=/`]
			]
		});
		expect(judgeRenders([resent, page()], PATH, WITNESS).ok).toBe(true);
	});

	it('refuses renders that lack a cache tag the visitor own page had', () => {
		const tagged = (t: string) =>
			page({
				headers: [
					['content-type', 'text/html'],
					['x-cfw-page-tags', t]
				]
			});
		expect(judgeRenders([tagged('["a"]'), tagged('["a"]')], PATH, WITNESS, '["b"]')).toEqual({
			ok: false,
			reason: 'cache tags the visitor had and the render lacks: b'
		});
		expect(judgeRenders([tagged('["a"]'), tagged('["a"]')], PATH, WITNESS, '["a"]').ok).toBe(
			true
		);
		// an extra tag ends the plan sooner, so it is no reason to refuse
		expect(
			judgeRenders([tagged('["a","c"]'), tagged('["a","c"]')], PATH, WITNESS, '["a"]').ok
		).toBe(true);
		// the two paths list the same tags in different orders
		const both = tagged('["a","b"]');
		expect(judgeRenders([both, both], PATH, WITNESS, '["b","a"]').ok).toBe(true);
	});

	it('fences a page whose renders carried different tags by all of them', () => {
		const tagged = (t: string) =>
			page({
				headers: [
					['content-type', 'text/html'],
					['x-cfw-page-tags', t]
				]
			});
		const verdict = judgeRenders(
			[tagged('["a","b"]'), tagged('["a","c"]')],
			PATH,
			WITNESS,
			'["a","c"]'
		);
		expect(verdict).toMatchObject({ ok: true, tags: ['a', 'b', 'c'] });
		// one render with no tags cannot be fenced by the other's, so any save ends the plan
		expect(judgeRenders([tagged('["a"]'), page()], PATH, WITNESS)).toMatchObject({
			ok: true,
			tags: []
		});
	});

	it('refuses a render that tried an effect, a non-200 answer, and a page that is not HTML', () => {
		const effect = page({ refused: [{ kind: 'mail', detail: 'x' }] });
		expect(judgeRenders([effect, page()], PATH, WITNESS).ok).toBe(false);
		expect(judgeRenders([page({ status: 302 }), page()], PATH, WITNESS).ok).toBe(false);
		const json = page({ headers: [['content-type', 'application/json']] });
		expect(judgeRenders([json, page()], PATH, WITNESS)).toEqual({
			ok: false,
			reason: 'not html'
		});
	});

	it('refuses two renders that differ where the compiler has no generator for the value', () => {
		const a = page({ body: '<p>first 4711</p>' });
		const b = page({ body: '<p>second 0815</p>' });
		expect(judgeRenders([a, b], PATH, WITNESS).ok).toBe(false);
	});

	it('keeps a dropped state write only from a path with no query string', () => {
		const dropped = page({ dropped: ['queue'] });
		expect(judgeRenders([dropped, dropped], PATH, WITNESS).ok).toBe(true);
		expect(judgeRenders([dropped, dropped], `${PATH}?token=1`, WITNESS).ok).toBe(false);
	});
});

describe('parsePrerenderRequest', () => {
	const job = { path: PATH, reason: 'link', priority: 0, depth: 0 };

	it('accepts a crawl that names local pages, header pairs and an origin', () => {
		expect(
			parsePrerenderRequest({ jobs: [job], headers: [['cookie', WITNESS]], origin: ORIGIN })
		).toEqual({ jobs: [job], headers: [['cookie', WITNESS]], origin: ORIGIN });
	});

	it('refuses an off-site path, an unknown reason, a malformed header, a bad origin, or a non-object', () => {
		const base = { jobs: [job], headers: [], origin: ORIGIN };
		expect(parsePrerenderRequest({ ...base, jobs: [{ ...job, path: '//evil.test/' }] })).toBe(
			undefined
		);
		expect(parsePrerenderRequest({ ...base, jobs: [{ ...job, reason: 'nope' }] })).toBe(
			undefined
		);
		expect(parsePrerenderRequest({ ...base, headers: [['cookie']] })).toBe(undefined);
		expect(parsePrerenderRequest({ ...base, origin: 'https://evil.test/x' })).toBe(undefined);
		expect(parsePrerenderRequest({ jobs: [job], headers: [] })).toBe(undefined);
		expect(parsePrerenderRequest('jobs')).toBe(undefined);
	});
});

describe('prerenderAction', () => {
	const body = (value: unknown) =>
		new Request('https://do.local/__prerender', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: typeof value === 'string' ? value : JSON.stringify(value)
		});
	const validBody = {
		jobs: [{ path: PATH, reason: 'link', priority: 0, depth: 0 }],
		headers: [['cookie', WITNESS]],
		origin: ORIGIN
	};
	const wordpress = { env: { CMS: 'wordpress' } } as unknown as SitePhpDurableObject;
	const drupalNoModule = { env: { CMS: 'drupal' } } as unknown as SitePhpDurableObject;

	it('refuses a GET and a body that is not a crawl', async () => {
		const get = await prerenderAction(wordpress, new Request('https://do.local/__prerender'));
		expect(get.status).toBe(405);
		expect((await prerenderAction(wordpress, body('not json'))).status).toBe(400);
	});

	it('answers 501 for a CMS with no renderer on this lane', async () => {
		const unrendered = { env: { CMS: 'no-renderer' } } as unknown as SitePhpDurableObject;
		expect((await prerenderAction(unrendered, body(validBody))).status).toBe(501);
	});

	it('answers 500 when the render throws, instead of letting it escape', async () => {
		// no interpreter has booted on this object, so the held renderer throws
		const response = await prerenderAction(drupalNoModule, body(validBody));
		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ error: expect.any(String) });
	});

	it('returns the core result and passes remembered action paths to the next crawl', async () => {
		const seen: (readonly string[])[] = [];
		const runner = async (
			_lane: SitePhpDurableObject,
			_req: unknown,
			known: readonly string[]
		) => {
			seen.push(known);
			return { rendered: [], actions: ['/user/logout'], skipped: [] } as PrerenderResult;
		};
		const first = await prerenderAction(wordpress, body(validBody), runner);
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({
			rendered: [],
			actions: ['/user/logout'],
			skipped: []
		});
		await prerenderAction(wordpress, body(validBody), runner);
		expect(seen[1]).toContain('/user/logout');
	});
});
