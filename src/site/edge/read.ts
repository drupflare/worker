import { cacheApiEnabled } from '../../ops/cache/api';
import { believedGeneration, fenceHolds, pageTagsOf } from '../../ops/edge/plan';
import { MODULE_HEADER_NAMES } from '../../ops/module/headers';
import { lookupPageMemo, memoAnswers, pageMemoHeaders, storePageMemo } from '../../ops/page/memo';
import { readPage, readStalePage, type StoredPage } from '../../ops/page/store';
import { servingFor, storesPath } from '../../ops/store-rule';
import { cmsOf } from '../../util/cms';
import { primeLanes } from '../memos';
import type { AuthState, EdgeRead, FrontContext } from '../types';
import { bypassesEdge, pageKeyUrl, pageMemoKey, readGeneration } from './cache';

/** the fence for a page that answers at `to`: no bump since its own generation named one of its tags */
const fenceTo = (site: string, to: number) => (from: number, tags: readonly string[]) =>
	fenceHolds(site, from, to, tags);

/** Reads the isolate memo and `caches.default`, and primes the lane pointer on the way. */
export async function readEdgeTiers(
	f: FrontContext,
	auth: AuthState
): Promise<Response | EdgeRead> {
	const { env, url, t0, site, path, serving, cache, origin, bucket, request } = f;
	const { personalised } = auth;
	const edgeWanted =
		serving &&
		url.searchParams.get('edge') !== '0' &&
		!personalised &&
		// a CMS that stores nothing in this environment has no copy to read
		storesPath(cmsOf(env), env, path);

	// before the first routing decision, so a cold isolate routes to the pool on request one;
	// concurrent with the generation read (separate maps, and only a miss routes)
	const [, generationRead] = await Promise.all([
		serving ? primeLanes(cache, origin, site, env.CONFIG_KV) : undefined,
		edgeWanted ? readGeneration(cache, origin, site, bucket) : undefined
	]);

	let generation: number | undefined;
	if (edgeWanted) {
		// with no edge cache to hold the pointer, what this isolate learned in the last minute stands
		generation =
			generationRead ?? (cacheApiEnabled(env) ? undefined : believedGeneration(site, t0));
		// the generation is still learned above; only the copies are skipped
		if (generation !== undefined && !bypassesEdge(request)) {
			const current = generation;
			// the key string first: a memo hit skips a URL parse and a `Request`
			const memoKey = pageMemoKey(origin, site, path);
			// the tier above `caches.default`, answered with no I/O (`anon-cached` is 0.70 ms of
			// cpuTime, nearly all of `x-worker-ms` is the read below)
			const held = lookupPageMemo(memoKey, t0);
			if (held && memoAnswers(held, current, fenceTo(site, current))) {
				// headers were assembled at store time; the generation and timing are stamped here
				const headers = pageMemoHeaders(memoKey, t0) ?? new Headers();
				headers.set('x-cfw-generation', String(current));
				headers.set('x-worker-ms', String(Date.now() - t0));
				return new Response(held.body, { status: held.status, headers });
			}
			const cachedKey = pageKeyUrl(origin, site, current, path);
			const cached = await cache.match(new Request(cachedKey, { method: 'GET' }));
			if (cached) {
				// names the tier that answered (the DO's own verdict stays separate)
				const headers = new Headers(cached.headers);
				headers.set('x-cfw-cache', 'EDGE');
				headers.set('x-cfw-edge', 'HIT');
				headers.set('cache-control', 'public, max-age=0, must-revalidate');
				// the tags serve the fence; a client has no use for them
				headers.delete('x-cfw-page-tags');
				// buffered, not streamed, so the memo can hold it (12 KB for the front page)
				const body = new Uint8Array(await cached.arrayBuffer());
				storePageMemo(
					memoKey,
					{
						body,
						status: cached.status,
						contentType:
							cached.headers.get('content-type') ?? 'text/html; charset=utf-8',
						// only the object's verdict and the module policy travel (a memo hit must
						// not claim an edge hit)
						headers: [...cached.headers].filter(
							([name]) =>
								MODULE_HEADER_NAMES.has(name) ||
								(name.startsWith('x-cfw-') &&
									name !== 'x-cfw-cache' &&
									name !== 'x-cfw-edge' &&
									name !== 'x-cfw-page-tags')
						),
						generation: current,
						tags: pageTagsOf(cached.headers.get('x-cfw-page-tags'))
					},
					t0
				);
				headers.set('x-worker-ms', String(Date.now() - t0));
				return new Response(body, {
					status: cached.status,
					headers
				});
			}
		}
	}
	return { wanted: edgeWanted, generation };
}

/** Reads the KV page tier, then the previous generation, before the object is asked. */
export async function readKvTier(f: FrontContext, edge: EdgeRead): Promise<Response | undefined> {
	const { env, t0, site, path, defer, stubOf, request } = f;
	const { wanted: edgeWanted, generation } = edge;
	// kv tier between the colo cache and the object: answers from any colo with no DO request;
	// it cannot live in the object because `serveFromStorage()` is synchronous
	if (edgeWanted && generation !== undefined && !bypassesEdge(request)) {
		const stored = await readPage(env, site, generation, path);
		// a colo with no `caches.default` copy would otherwise pay this read on every view
		if (stored) return answerFromKv(f, generation, stored, 'MISS');
		// a bump changes the key and deletes nothing, so the previous generation is still in kv
		// (the cold path it replaces is 802 ms at p50 against 4-5 warm); the refill is queued
		const stale =
			servingFor(cmsOf(env)).staleGenerations === false
				? undefined
				: await readStalePage(env, site, generation, path, {
						neverStale: env.NEVER_STALE,
						holds: fenceTo(site, generation)
					});
		// a page the fence holds for is current, so it answers as a hit and needs no refill
		if (stale?.fenced) return answerFromKv(f, generation, stale.page, 'FENCED');
		if (stale) {
			defer(
				stubOf()
					.fetch(new Request(`https://do.local/__fill?path=${encodeURIComponent(path)}`))
					.then(() => undefined)
					.catch(() => undefined)
			);
			return new Response(stale.page.html, {
				status: stale.page.status,
				headers: {
					...stale.page.headers,
					'content-type': stale.page.contentType,
					'x-cfw-cache': 'KV',
					'x-cfw-edge': 'STALE',
					'x-cfw-stale-behind': String(stale.behind),
					'x-cfw-generation': String(generation),
					// revalidate always: the body is a content change behind
					'cache-control': 'public, max-age=0, must-revalidate',
					'x-worker-ms': String(Date.now() - t0)
				}
			});
		}
	}
	return undefined;
}

/** answers with a KV page at `generation`, and holds it in the isolate memo for that generation */
function answerFromKv(
	f: FrontContext,
	generation: number,
	page: StoredPage,
	edgeTier: 'MISS' | 'FENCED'
): Response {
	const { t0, origin, site, path } = f;
	storePageMemo(
		pageMemoKey(origin, site, path),
		{
			body: new TextEncoder().encode(page.html),
			status: page.status,
			contentType: page.contentType,
			headers: [
				['x-cfw-generation', String(generation)],
				...Object.entries(page.headers ?? {})
			],
			generation,
			tags: page.tags
		},
		t0
	);
	return new Response(page.html, {
		status: page.status,
		headers: {
			...page.headers,
			'content-type': page.contentType,
			'x-cfw-cache': 'KV',
			'x-cfw-edge': edgeTier,
			'x-cfw-generation': String(generation),
			'cache-control': 'public, max-age=0, must-revalidate',
			'x-worker-ms': String(Date.now() - t0)
		}
	});
}
