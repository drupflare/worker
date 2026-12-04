import { describe, expect, it } from 'vitest';
import { SPILL_TABLE } from '../../src/do/elastic';
import { fillOne } from '../../src/do/fill';
import { GrowthRefused, syncGrowthCap } from '../../src/do/growth/cap';
import { effectBase } from '../../src/do/growth/retry';
import { RERUN_MARKS_KEY } from '../../src/do/keys';
import { elasticArm } from '../../src/runtime/elastic-binary-call';
import type { SitePhpDurableObject } from '../../src/site-do';
import { differing, digestTables } from '../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

/**
 * The serve-path refusal re-run, against a real stock Drupal front page on the translated interpreter.
 *
 * The governor's own refusal is not exercised here. On this build the stock front page renders in the
 * 64 MiB the interpreter boots with and never grows linear memory, so no cap above the boot size binds,
 * and a cap below it is lifted to the memory the object already holds. The first attempt is therefore
 * a refusal injected before any PHP runs, with the effects base taken from the booted interpreter. That
 * is the same decision and the same re-run the governor would drive; only the source of the refusal
 * differs. A varbase-sized render is what exercises the real governor, and that is a deployed read.
 */

const REQUEST_TIMEOUT = 900_000;
const PATH = '/';
const KEYS = [
	'GROWTH_CAP_BYTES',
	'GROWTH_GOVERNOR',
	'ELASTIC_FRAMES',
	'ELASTIC_STORE',
	'ELASTIC_CAP_MIB',
	'ELASTIC_SPILL_ROWS',
	'ELASTIC_TRIGGER',
	'KEEL_RERUN_GUARD',
	'KEEL_RERUN_COOLDOWN_MS'
];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** what one arm reports back out of its object; plain values only, since they cross the isolate boundary */
interface Arm {
	refused: boolean;
	html: string | null;
	before: ReturnType<typeof digestTables>;
	after: ReturnType<typeof digestTables>;
	/** `key_value` rows as `collection/name=length:hash`, UUIDs masked, since each install mints its own */
	kv: string[];
	retry: { retried: number; failed: number; refused: Record<string, number> } | null;
	seam: boolean;
	spill: boolean;
	/** the rerun guard's `cfw_meta` row, or null when it was never written */
	marks: string | null;
	/** a rerun was still marked live in the object after the fill */
	live: boolean;
	/** what `fillOne()` returned, for a failure the assertions can only report as a null */
	outcome: string;
}

/** the front page with the per-request tokens Drupal mints masked, so two renders compare on what they serve */
const normal = (html: string) =>
	html
		.replace(/name="form_build_id" value="[^"]*"/g, 'name="form_build_id" value="<id>"')
		.replace(/name="form_token" value="[^"]*"/g, 'name="form_token" value="<token>"')
		.replace(/[0-9a-f]{32,}/g, '<hex>');

/** a value's length and a 32-bit hash; enough to tell two key_value rows apart without shipping them */
const fingerprint = (s: string) => {
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
	return `${s.length}:${h}`;
};

/** the entries of `a` and `b` that only one of them holds */
const symmetric = (a: string[], b: string[]) => {
	const sa = new Set(a);
	const sb = new Set(b);
	return [...a.filter((x) => !sb.has(x)), ...b.filter((x) => !sa.has(x))];
};

/**
 * One fresh object, installed the way the journey spec installs it, and one `fillOne()` of the front
 * page under the settings given. `inject` makes the first render answer a refusal before it runs.
 */
function renderOnce(
	vars: Record<string, string>,
	inject = false,
	seed?: (host: SitePhpDurableObject) => void
): Promise<Arm> {
	return inObject(freshSite(), async (site: ServeDo) => {
		const target = site.env as unknown as Record<string, string | undefined>;
		for (const k of KEYS) delete target[k];
		Object.assign(target, vars);
		(site as { elasticArm?: unknown }).elasticArm = elasticArm;
		await site.fetch(new Request('https://do.local/__migrate?all=1'));
		await site.fetch(
			new Request('https://do.local/__firstrun', {
				method: 'POST',
				body: JSON.stringify({ adminPass: 'cfw-Paged-Serve-Pass', siteName: 'Paged' }),
				headers: { 'content-type': 'application/json' }
			})
		);
		const host = site as unknown as SitePhpDurableObject;
		if (inject) {
			const real = host.runJsonMaybeParked.bind(host);
			let first = true;
			host.runJsonMaybeParked = async (code: string) => {
				if (!first) return real(code);
				first = false;
				// the effects base a real run takes once the interpreter is up; nothing has run since.
				// Assigned, not defaulted: `fetchRequest()` clears it per request, and an install left one
				await host.ensurePhp();
				host.effectBase = effectBase(host);
				throw new GrowthRefused(undefined, undefined, true);
			};
		}
		seed?.(host);
		const before = digestTables(site);
		syncGrowthCap(host);
		let refused = false;
		let outcome: unknown;
		try {
			outcome = await fillOne(host, PATH);
		} catch (e) {
			if (!(e instanceof GrowthRefused)) throw e;
			refused = true;
		}
		const row = site.sql.exec('SELECT html FROM cfw_page WHERE path = ?', PATH).toArray()[0] as
			{ html: string } | undefined;
		const rows = site.sql
			.exec("SELECT collection || '/' || name AS k, value AS v FROM key_value")
			.toArray() as { k: string; v: string }[];
		const kv = rows.map(
			(r) => `${r.k.replace(UUID, 'UUID')}=${fingerprint(String(r.v).replace(UUID, 'UUID'))}`
		);
		const retry = (site as { serveRetry?: Arm['retry'] }).serveRetry ?? null;
		return {
			refused,
			html: row?.html ?? null,
			before,
			after: digestTables(site),
			kv,
			retry: retry && {
				retried: retry.retried,
				failed: retry.failed,
				refused: retry.refused
			},
			seam: (site as { seamOverride?: unknown }).seamOverride !== undefined,
			marks: host.metaGet(RERUN_MARKS_KEY),
			live: host.rerunLive === true,
			spill:
				site.sql
					.exec(
						"SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?",
						SPILL_TABLE
					)
					.toArray().length > 0,
			outcome: JSON.stringify(outcome ?? null).slice(0, 800)
		};
	});
}

describe('a refused serve render re-run on the paged interpreter', () => {
	it(
		'answers the front page the uncapped native render would, with the same database, n=3',
		async () => {
			// sequential: the settings are one env object shared by every object in the isolate
			const want: Arm[] = [];
			const got: Arm[] = [];
			for (let i = 0; i < 3; i++) want.push(await renderOnce({ GROWTH_GOVERNOR: '0' }));
			for (let i = 0; i < 3; i++)
				got.push(
					await renderOnce({ ELASTIC_TRIGGER: 'refusal', ELASTIC_FRAMES: '1024' }, true)
				);
			for (const arm of want) {
				expect(arm.refused, arm.outcome).toBe(false);
				expect(arm.html).not.toBeNull();
			}
			// two native installs differ in key_value rows that hold random keys; those are the spread.
			// Matched by row name: a value that differs between installs has a different entry in each.
			const nameOf = (entry: string) => entry.slice(0, entry.indexOf('='));
			const volatile = new Set(symmetric(want[0]!.kv, want[1]!.kv).map(nameOf));
			const wantHtml = normal(want[0]!.html!);
			for (const arm of got) {
				expect(arm.refused, `the re-run must answer: ${JSON.stringify(arm.retry)}`).toBe(
					false
				);
				expect(arm.retry).toEqual({ retried: 1, failed: 0, refused: {} });
				expect(normal(arm.html!)).toBe(wantHtml);
				expect(
					differing(arm.after, want[0]!.after).filter((t) => t !== 'key_value')
				).toEqual([]);
				const moved = symmetric(arm.kv, want[0]!.kv).filter(
					(e) => !volatile.has(nameOf(e))
				);
				expect(moved, 'key_value rows the paged run wrote differently').toEqual([]);
				expect(arm.seam, 'the paged session must leave the shipped seam').toBe(false);
				expect(arm.spill, 'the scratch spill table must be dropped').toBe(false);
			}
		},
		REQUEST_TIMEOUT
	);

	it(
		'with the guard on, a rerun that ends leaves no in-flight mark and answers the page',
		async () => {
			const arm = await renderOnce(
				{ ELASTIC_TRIGGER: 'refusal', ELASTIC_FRAMES: '1024', KEEL_RERUN_GUARD: '1' },
				true
			);
			expect(arm.refused, JSON.stringify(arm.retry)).toBe(false);
			expect(arm.html).not.toBeNull();
			expect(arm.retry).toEqual({ retried: 1, failed: 0, refused: {} });
			const marks = JSON.parse(arm.marks ?? '{}') as { inflight?: unknown };
			expect(arm.marks, 'the guard writes its row').not.toBeNull();
			expect(marks.inflight).toBeUndefined();
			expect(arm.live).toBe(false);
		},
		REQUEST_TIMEOUT
	);

	it(
		'with the guard on, a path whose last rerun was killed is answered at once and not run again',
		async () => {
			const arm = await renderOnce(
				{ ELASTIC_TRIGGER: 'refusal', ELASTIC_FRAMES: '1024', KEEL_RERUN_GUARD: '1' },
				true,
				(host) =>
					host.metaSet(
						RERUN_MARKS_KEY,
						JSON.stringify({ inflight: { path: PATH, at: 1 }, blocked: {} })
					)
			);
			expect(arm.refused, arm.outcome).toBe(true);
			expect(arm.html).toBeNull();
			expect(arm.retry).toMatchObject({
				retried: 0,
				failed: 0,
				refused: { 'killed-before': 1 }
			});
			expect(arm.seam, 'no paged session may have started').toBe(false);
			const marks = JSON.parse(arm.marks ?? '{}') as {
				inflight?: unknown;
				blocked: Record<string, number>;
			};
			expect(marks.inflight).toBeUndefined();
			expect(Object.keys(marks.blocked)).toEqual([PATH]);
			expect(differing(arm.after, arm.before)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'with the trigger off, the injected refusal is answered and nothing is re-run',
		async () => {
			const arm = await renderOnce({}, true);
			expect(arm.refused, arm.outcome).toBe(true);
			expect(arm.html).toBeNull();
			expect(arm.retry?.retried ?? 0).toBe(0);
			expect(arm.retry?.failed ?? 0).toBe(0);
			expect(differing(arm.after, arm.before)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'answers the original refusal and leaves the site as it was when the paged re-run fails',
		async () => {
			// one spill row is the budget; the paged run spends it at its first eviction and throws
			const arm = await renderOnce(
				{
					ELASTIC_TRIGGER: 'refusal',
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'tiered:1',
					ELASTIC_SPILL_ROWS: '1'
				},
				true
			);
			expect(arm.refused, arm.outcome).toBe(true);
			expect(arm.retry).toEqual({ retried: 1, failed: 1, refused: {} });
			expect(arm.html).toBeNull();
			expect(differing(arm.after, arm.before)).toEqual([]);
			expect(arm.seam).toBe(false);
			expect(arm.spill).toBe(false);
		},
		REQUEST_TIMEOUT
	);
});
