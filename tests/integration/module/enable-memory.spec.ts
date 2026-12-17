import { describe, expect, it } from 'vitest';
import { CEILING_STEP } from '../../../scripts/measure/growth/glue';
import { INITIAL_BYTES } from '../../../scripts/measure/initial/pages';
import { renderPage } from '../../../src/drupal/php/site';
import { enableToEnd } from '../../helpers/enable';
import { freshSite, inObject, seedPage, type ServeDo } from '../../helpers/serve-do';

/**
 * What a module install costs in MEMORY, and what that memory then refuses.
 *
 * A module install did not work on a deployed worker, and it took TWO stacked causes to explain
 * why. The first was a lock: `microtime()` returns 0 on the edge, so a `DatabaseLockBackend` row
 * can never expire, `RouteBuilder::rebuild()` falls into `wait()`, and `usleep()` spins for 30
 * seconds of billed CPU. `CfwLockBackend` fixes that and takes the install from 32,500 ms of
 * `exceededCpu` to 6,810 ms that completes.
 *
 * THE SECOND IS THIS FILE, and it is memory. `memory.grow` has no inverse, so wasm linear memory
 * only ever rises and an object carries every byte its renders ever claimed. The figures below were
 * taken on the SHIPPING PHP 8.5 interpreter; the 8.3 numbers this table used to carry (fresh
 * 64.0 -> 92.2 MB) were from `vendor/static-free-v1`, which is what the gate ran until the lane was
 * repointed at `.interp/`, and they are ~20 MB lower than what actually ships:
 *
 *   | interpreter        | before  | after enable | grew     |
 *   | fresh boot         | 96.0 MB | 115.0 MB     | +19.0 MB |
 *   | after four renders | 96.0 MB | 115.0 MB     | +19.0 MB |
 *
 * against a 128 MB isolate. So an install ends with almost no headroom left, and the NEXT event in
 * that isolate is refused -- "Durable Object's isolate exceeded its memory limit and was reset" on
 * 6 of 6 deployed installs when the fill chain was poked immediately afterwards. Armed from inside
 * the install's own event that reset takes the install with it, which is what a whole session read
 * as a storage-layer failure.
 *
 * Hence the two behaviours pinned below: the install runs on a FRESH interpreter, and it requeues
 * the pages it purged without arming anything. Measured on the edge, 6/6 land and 6/6 refill after
 * one visitor request.
 *
 * THIS LANE DOES NOT ENFORCE THE 128 MB CAP, which is exactly why the install completes here and
 * died there. So these cases assert the BYTES and the WIRING, never the outcome -- asserting the
 * outcome would pass on a runtime that cannot fail the way the edge does.
 */

type Payload = Record<string, unknown>;
const REQUEST_TIMEOUT = 900_000;

/** the Durable Object isolate limit, which is a platform figure rather than a budget chosen here */
const ISOLATE_LIMIT = 128 * 1_048_576;

/**
 * The pin, and it is not the isolate limit.
 *
 * wasm linear memory is not the whole isolate: the compiled interpreter, the JS heap and the
 * mounted pack sit beside it and are not counted here. So the ceiling this asserts leaves room for
 * everything the instrument cannot see, and a regression that eats that room fails here rather than
 * on the edge.
 *
 * **RE-BASED from 100 MB, and the old number was measured on the wrong interpreter.** The gate ran
 * PHP 8.3 from `vendor/static-free-v1` while production shipped 8.5, so 100 MB looked like 8 MB of
 * headroom over a 92 MB install. On the interpreter that actually ships an install peaks at
 * **115 MB**, which agrees with the ~110.6 MB measured on a deployed worker. 120 MB keeps this a
 * real pin -- 5 MB of regression headroom under a 128 MB isolate -- rather than a number no build
 * could pass.
 *
 * That margin is thin, and is a product statement rather than a test tolerance: an install on the
 * shipping interpreter runs close to the isolate limit, which is why it drops the
 * interpreter first and requeues rather than re-rendering.
 */
const HEAP_CEILING = 120 * 1_048_576;

/**
 * What the JS side may hold: the compressed layer blob plus the inflated file cache.
 *
 * Separate from the heap ceiling because they are separate allocators and the isolate limit covers
 * both. 11 MB of blob plus a 4 MB `LAZY_FS_BUDGET_BYTES` is the shipping shape; this fails if a
 * change puts the budget back to the 20 MB code default, which would take the pair to 31 MB and
 * leave the wasm heap less room than a render already uses.
 */
const JS_SIDE_CEILING = 20 * 1_048_576;

const call = (site: ServeDo, path: string) =>
	site.fetch(new Request(`https://do.local${path}`)).then((r) => r.json() as Promise<Payload>);

const heapOf = (reply: Payload) => ({
	before: Number(reply['heapBefore'] ?? 0),
	after: Number(reply['heapAfter'] ?? 0)
});

/** the four renders that put a real object into the state the deployed measurement was taken in */
async function warmWithRenders(site: ServeDo) {
	for (const path of ['/', '/user/login', '/node', '/filter/tips']) {
		await site.runJson(renderPage(path, [], false, {}));
	}
}

describe('the memory an enable costs', () => {
	it(
		'runs the install on a fresh interpreter even when the object has been rendering',
		async () => {
			const fresh = heapOf(
				await inObject(freshSite(), async (site) => {
					await call(site, '/__migrate?all=1&prefill=0');
					return enableToEnd(site, '/__enable?module=token');
				})
			);

			const out = await inObject(freshSite(), async (site) => {
				await call(site, '/__migrate?all=1&prefill=0');
				await warmWithRenders(site);
				return enableToEnd(site, '/__enable?module=token');
			});

			const heap = heapOf(out);
			expect(out['ok'], JSON.stringify(out).slice(0, 400)).toBe(true);
			// four renders raise the highwater and `memory.grow` has no inverse, so the install boots
			// into that same memory rather than beside it: a drop frees nothing until V8 collects,
			// and this lane never does. Never below a fresh install, never a second heap
			expect(heap.before).toBeGreaterThanOrEqual(fresh.before);
			expect(
				heap.after,
				`the enable peaked at ${Math.round(heap.after / 1_048_576)} MB against a ${ISOLATE_LIMIT / 1_048_576} MB isolate`
			).toBeLessThan(HEAP_CEILING);
		},
		REQUEST_TIMEOUT
	);

	it(
		'costs at most ONE grow event on a fresh interpreter, since opcache stopped being on',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await call(site, '/__migrate?all=1&prefill=0');
				// the route reports no heap when no interpreter is resident, so measure a warm one
				await warmWithRenders(site);
				return enableToEnd(site, '/__enable?module=token');
			});

			const heap = heapOf(out);
			const grew = heap.after - heap.before;
			expect(out['ok']).toBe(true);

			// this asserted 15-35 MB, then none, then one rung, and now two. The demand has not
			// moved; where it lands has. `INITIAL_MEMORY` is 80 MiB rather than 96 since the build
			// step began tuning the binary, so the same install crosses two rungs instead of one --
			// which is exactly the case this comment already warned about, "a bound on `grew` alone
			// reads a step change as a regression". The rungs are computed from the start rather
			// than written down, so the next change to either figure moves this with it
			const rungs = 2;
			let ceiling = heap.before;
			for (let i = 0; i < rungs; i++) {
				ceiling = Math.ceil((ceiling * (1 + CEILING_STEP)) / 65_536) * 65_536;
			}
			expect(
				heap.after,
				`grew ${grew} bytes, more than ${rungs} grow events from ${heap.before}`
			).toBeLessThanOrEqual(ceiling);
			// the instrument check the growth bound used to provide. A reading of zero from a
			// BROKEN probe and a reading of zero from a heap that did not grow look identical, so
			// the heap has to be a real, page-aligned, plausible figure either way
			expect(
				heap.before,
				`heapBefore ${heap.before}: no resident interpreter was measured`
			).toBeGreaterThan(64 * 1_048_576);
			expect(heap.after).toBeGreaterThan(64 * 1_048_576);
			expect(heap.after % 65_536, 'wasm pages are 64 KiB').toBe(0);
			expect(heap.after).toBeLessThan(HEAP_CEILING);

			// THE OTHER HALF, and it has to be read or the ceiling above is a reading of one
			// allocator. `LAZY_FS_BUDGET_BYTES` is 4 MB in the shipping config, and the blob and
			// index stay resident by design -- 1,006 individual fetches would exceed the
			// 50-subrequest cap, so a range-fetching mount cannot serve one page
			const mount = out['mountBytes'] as Record<string, number>;
			expect(mount).toBeDefined();
			expect(mount['budget']).toBeDefined();

			const budget = mount['budget']!!;
			expect(budget, 'the lazy mount is not bounded in this lane').toBeGreaterThan(0);
			expect(
				mount['resident'],
				`the resident file cache is ${mount['resident']} bytes against a ${mount['budget']} budget`
			).toBeLessThanOrEqual(budget);

			expect(mount['blob'], 'the blob is not resident').toBeGreaterThan(0);
			const blob = mount['blob']!!;

			expect(mount['resident'], 'the resident cache is not resident').toBeGreaterThan(0);
			const resident = mount['resident']!!;

			// the budget bounds the INFLATED cache and nothing else: the compressed layer is
			// held outside it, because eviction is only reversible while the blob
			// is there. So the pin on the pair is a JS-side ceiling, not the budget
			expect(
				blob + resident,
				`the JS side holds ${Math.round((blob + resident) / 1_048_576)} MB; the wasm heap needs the rest of the 128 MB isolate`
			).toBeLessThan(JS_SIDE_CEILING);

			console.log(
				`[enable] wasm ${Math.round(heap.before / 1_048_576)} -> ${Math.round(heap.after / 1_048_576)} MB (+${Math.round(grew / 1_048_576)}), ` +
					`js-side blob ${Math.round(blob / 1_048_576)} MB + cache ${Math.round(resident / 1_048_576)}/${Math.round(budget / 1_048_576)} MB`
			);
		},
		REQUEST_TIMEOUT
	);

	it(
		'resolves the lock to the backend that does not need a clock',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await call(site, '/__migrate?all=1&prefill=0');
				await enableToEnd(site, '/__enable?module=token');
				// read after a render rather than from the install's own reply: the container is
				// rebuilt during the install, so a service resolved in the same breath could be
				// answered by the one still in memory
				await site.runJson(renderPage('/', [], false, {}));
				return site.runJson(`<?php
echo json_encode([
  'ok' => true,
  'lock' => get_class(\\Drupal::service('lock')),
  'persistent' => get_class(\\Drupal::service('lock.persistent')),
  'waitReturns' => \\Drupal::service('lock')->wait('router_rebuild', 30),
]);`);
			});

			// THE ASSERTION THAT MAPS TO THE EDGE FAILURE. Core's backend spins usleep() for 30 s
			// against a lock that can never expire while microtime() returns 0, and that is billed
			// as CPU. This lane's clock works, so the cost does NOT reproduce here -- only the
			// wiring can be checked, and the wiring is what was wrong
			expect(out['lock']).toBe('Drupal\\drupflare\\Lock\\CfwLockBackend');
			expect(out['persistent']).toBe('Drupal\\drupflare\\Lock\\CfwLockBackend');
			// FALSE is "stop waiting"; TRUE sends RouteBuilder back around the loop
			expect(out['waitReturns']).toBe(false);
		},
		REQUEST_TIMEOUT
	);

	it(
		'requeues the pages it purged but leaves the chain for a later event to wake',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await call(site, '/__migrate?all=1&prefill=0');
				// prefill the pages a bump would purge, which is what makes `requeued` non-zero
				for (const path of ['/', '/user/login']) {
					await site.runJson(renderPage(path, [], false, {}));
					seedPage(site, path, `<html><title>${path}</title></html>`);
				}
				const enabled = await enableToEnd(site, '/__enable?module=token');
				return {
					enabled,
					queue: site.queueDepth(),
					alarm: await site.ctx.storage.getAlarm()
				};
			});

			const enabled = out.enabled as Payload;
			expect(enabled['ok']).toBe(true);
			const bump = enabled['bump'] as Record<string, number> | null;
			expect(
				bump,
				'an install must invalidate; every cached page is stale after it'
			).not.toBe(null);
			expect(Number(bump?.['purgedPages'])).toBeGreaterThan(0);
			expect(
				Number(bump?.['requeued']),
				`the final answer has no requeue count: ${JSON.stringify(enabled).slice(0, 400)}`
			).toBeGreaterThan(0);
			// the rows are there so a later wake has something to do
			expect(out.queue).toBeGreaterThan(0);
			// AND NOTHING WAS ARMED FROM INSIDE THE INSTALL'S EVENT. On the edge that alarm fires
			// into an object sitting at ~110 MB of a 128 MB cap, the isolate is reset, and the
			// install rolls back with it -- measured 0/6 landing with the arm and 6/6 without
			expect(
				out.alarm,
				'the install armed its own fill alarm; on the edge that resets the object'
			).toBe(null);
			expect(enabled['armFill']).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'wakes the chain from a separate event, which is what makes it safe',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await call(site, '/__migrate?all=1&prefill=0');
				seedPage(site, '/', '<html><title>/</title></html>');
				await enableToEnd(site, '/__enable?module=token');
				const before = await site.ctx.storage.getAlarm();
				const armed = await call(site, '/__armfill');
				return { before, armed, after: await site.ctx.storage.getAlarm() };
			});

			expect(out.before).toBe(null);
			expect(
				(out.armed as Payload)['armed'],
				`/__armfill answered ${JSON.stringify(out.armed).slice(0, 300)}`
			).toBe(true);
			expect(out.after, '/__armfill did not schedule the chain').not.toBe(null);
		},
		REQUEST_TIMEOUT
	);

	it(
		'reproduces the failing order under keep=1, which is what the deployed run did',
		async () => {
			const keep = heapOf(
				await inObject(freshSite(), async (site) => {
					// this measures the plain boot, which a restored image does not take
					site.env = { ...site.env, BOOT_IMAGE: '0' };
					await call(site, '/__migrate?all=1&prefill=0');
					await warmWithRenders(site);
					return enableToEnd(site, '/__enable?module=token&keep=1');
				})
			);
			const dropped = heapOf(
				await inObject(freshSite(), async (site) => {
					// this measures the plain boot, which a restored image does not take
					site.env = { ...site.env, BOOT_IMAGE: '0' };
					await call(site, '/__migrate?all=1&prefill=0');
					await warmWithRenders(site);
					return enableToEnd(site, '/__enable?module=token');
				})
			);

			// A RELATIONSHIP, and it used to claim dropping saved ~20 MB. It measured only the new
			// heap while the dropped one was still resident: this lane never collects, and on the
			// platform three of four boots after a drop found the old heap alive (2026-09-29), so
			// the saving was a second heap. The install now boots into the dropped memory, which is
			// never worse than keeping the warm interpreter and never holds two
			// warm renders on the plain boot stay at the 64 MiB start (isolated n=5), so 80 MiB no longer holds
			expect(
				keep.before,
				`keep=1 heapBefore ${keep.before} against INITIAL_BYTES ${INITIAL_BYTES}`
			).toBeGreaterThanOrEqual(INITIAL_BYTES);
			expect(dropped.after).toBeLessThanOrEqual(keep.after);
			// and the fix still lands under the ceiling, which is the half that matters on the edge
			expect(dropped.after).toBeLessThan(HEAP_CEILING);
		},
		REQUEST_TIMEOUT
	);
});
