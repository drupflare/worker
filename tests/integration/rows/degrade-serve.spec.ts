import { describe, expect, it } from 'vitest';
import { shellCandidates } from '../../../src/do/shell';
import type { SitePhpDurableObject } from '../../../src/site-do';
import {
	freshSite,
	inObject,
	markProvisioned,
	seedDailyRows,
	seedPage
} from '../../helpers/serve-do';

describe('the object reads its own meters', () => {
	it('stays normal however many rows are spent, since no daily meter caps them', async () => {
		const d = await inObject(freshSite(), (obj) => {
			seedDailyRows(obj, 10_000_000);
			return obj.degradation();
		});
		expect(d.level).toBe('normal');
		expect(d.cron).toBe(true);
	});
});

/**
 * Shell candidacy, counted from the pages a site has actually rendered.
 *
 * The measurement that decides whether authenticated caching is worth finishing HERE. A site whose
 * theme auto-placeholders nothing has zero candidates and gains nothing from fragment assembly
 * however well it is built, so this is the input rather than an implementation detail.
 */
describe('shell candidates on the serve-stats surface', () => {
	it('counts a placeholdered page as a candidate and a plain one as not', async () => {
		const out = await inObject(freshSite(), (obj) => {
			markProvisioned(obj);
			seedPage(
				obj,
				'/a',
				'<html><body><span data-big-pipe-placeholder-id="m"></span></body></html>'
			);
			seedPage(obj, '/b', '<html><body>fully rendered</body></html>');
			return obj.shellCandidates();
		});
		expect(out.safe).toBe(1);
		expect(out.unsafe).toBe(1);
		expect(Object.keys(out.reasons)[0]).toContain('no placeholders');
		// the seeded row above cannot occur in production -- fillOne() refuses a session-carrying
		// response and an anonymous render carries no placeholders -- so the count is exercised here
		// and unanswerable on a real site. Stated on the result rather than left as a zero
		expect(out.answerable).toBe(false);
		expect(out.how).toContain('harvest');
	});

	it('reads the stored pages one row at a time, not as one array of every page', () => {
		const pages = ['<p>a</p>', '<p>b</p>', '<span data-big-pipe-placeholder-id="m"></span>'];
		let toArrayCalls = 0;
		const cursor = {
			*[Symbol.iterator]() {
				for (const html of pages) yield { html };
			},
			toArray() {
				toArrayCalls++;
				return pages.map((html) => ({ html }));
			}
		};
		const site = { ensureServeTables: () => {}, sql: { exec: () => cursor } };
		const out = shellCandidates(site as unknown as SitePhpDurableObject);
		expect(out.safe).toBe(1);
		expect(out.unsafe).toBe(2);
		expect(toArrayCalls).toBe(0);
	});

	it('reports zero candidates on a site with no pages, rather than dividing by nothing', async () => {
		const out = await inObject(freshSite(), (obj) => {
			markProvisioned(obj);
			return obj.shellCandidates();
		});
		expect(out.safe).toBe(0);
		expect(out.unsafe).toBe(0);
		expect(out.reasons).toEqual({});
		expect(out.answerable).toBe(false);
	});
});

/**
 * The core-version invalidation, reached through the object.
 *
 * Two permanent rows embed the core version in every asset URL. On an upgrade whose diff changes
 * `core/misc/ajax.js` -- which 11.4.4 -> 11.4.5 does -- a site would serve new JavaScript at a URL
 * still advertising the old version, and a browser holding the old copy has no reason to refetch.
 */
describe('invalidating the version-pinned caches', () => {
	const seedPinned = (obj: {
		sql: { exec: (t: string, ...b: unknown[]) => unknown };
		ensureServeTables: () => void;
	}) => {
		obj.sql.exec(
			'CREATE TABLE IF NOT EXISTS cache_discovery (cid TEXT PRIMARY KEY, data BLOB)'
		);
		obj.sql.exec('CREATE TABLE IF NOT EXISTS cache_data (cid TEXT PRIMARY KEY, data BLOB)');
		obj.sql.exec(
			"INSERT OR REPLACE INTO cache_discovery (cid, data) VALUES ('library_info:olivero', 'x')"
		);
		obj.sql.exec("INSERT OR REPLACE INTO cache_discovery (cid, data) VALUES ('keep:me', 'x')");
		obj.sql.exec(
			"INSERT OR REPLACE INTO cache_data (cid, data) VALUES ('fonts:olivero:abc', 'x')"
		);
	};
	const count = (
		obj: { sql: { exec: (t: string) => { toArray(): unknown[] } } },
		t: string,
		p: string
	) => obj.sql.exec(`SELECT cid FROM ${t} WHERE cid LIKE '${p}%'`).toArray().length;

	it('drops the pinned rows when the stored version is older', async () => {
		const out = await inObject(freshSite(), (obj) => {
			markProvisioned(obj);
			seedPinned(obj);
			obj.metaSet('core_version', '11.4.4');
			const before = count(obj, 'cache_discovery', 'library_info');
			obj.invalidateOnCoreUpgrade();
			return {
				before,
				after: count(obj, 'cache_discovery', 'library_info'),
				fonts: count(obj, 'cache_data', 'fonts:'),
				kept: count(obj, 'cache_discovery', 'keep:'),
				recorded: obj.metaGet('core_version')
			};
		});
		expect(out.before).toBe(1);
		expect(out.after).toBe(0);
		expect(out.fonts).toBe(0);
		expect(out.kept, 'only the pinned rows go').toBe(1);
		expect(out.recorded).not.toBe('11.4.4');
	});

	it('leaves them alone on a site whose version has not moved', async () => {
		const out = await inObject(freshSite(), (obj) => {
			markProvisioned(obj);
			seedPinned(obj);
			// no stored version: a database built before the key existed is a baseline, not an upgrade
			obj.invalidateOnCoreUpgrade();
			return count(obj, 'cache_discovery', 'library_info');
		});
		expect(out).toBe(1);
	});

	/**
	 * THE WIRING, not the method.
	 *
	 * The three tests around this one call `invalidateOnCoreUpgrade()` directly, so they prove the
	 * method works and say nothing about whether anything calls it -- removing the call site left
	 * them all green. This one drives `handle()` and is the only one that fails if the object stops
	 * consulting it.
	 */
	it('is reached by a real request, not just by a direct call', async () => {
		const out = await inObject(freshSite(), async (obj) => {
			markProvisioned(obj);
			obj.metaSet('first_run_at', String(Date.now()));
			seedPinned(obj);
			obj.metaSet('core_version', '11.4.4');
			const url = new URL('https://site.example/__serve?path=/');
			await obj.handle(new Request(url), url);
			return {
				pinned: count(obj, 'cache_discovery', 'library_info'),
				recorded: obj.metaGet('core_version')
			};
		});
		expect(out.pinned, 'handle() did not consult the core-version check').toBe(0);
		expect(out.recorded).not.toBe('11.4.4');
	});

	it('checks once per object lifetime, not once per request', async () => {
		const out = await inObject(freshSite(), (obj) => {
			markProvisioned(obj);
			seedPinned(obj);
			obj.metaSet('core_version', '11.4.4');
			const first = obj.invalidateOnCoreUpgrade();
			const second = obj.invalidateOnCoreUpgrade();
			return { first: first?.deleted ?? -1, second };
		});
		expect(out.first).toBe(2);
		expect(out.second, 'a warm object must not re-read meta on every request').toBeUndefined();
	});
});
