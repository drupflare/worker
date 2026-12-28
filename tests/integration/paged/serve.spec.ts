import { describe, expect, it } from 'vitest';
import { SPILL_TABLE } from '../../../src/do/elastic';
import { fillOne } from '../../../src/do/fill';
import { GrowthRefused, syncGrowthCap } from '../../../src/do/growth/cap';
import { effectBase } from '../../../src/do/growth/retry';
import { notePlatformKill } from '../../../src/do/heavy-routes';
import { RENDER_JOB_KEY, RERUN_MARKS_KEY, STEP_JOB_KEY } from '../../../src/do/keys';
import { renderJobStats } from '../../../src/do/render-job';
import { serve } from '../../../src/do/routes/serve';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { differing, digestTables } from '../../helpers/db-digest';
import { loginJar } from '../../helpers/drupal-forms';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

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
	'KEEL_RERUN_COOLDOWN_MS',
	'KEEL_RENDER_JOB',
	'CONTINUATION',
	'CONTINUATION_POLLS',
	'KEEL_HEAVY_ROUTES',
	'CMS',
	'KEEL_CHAIN_SLICES',
	'KEEL_CUT',
	'KEEL_INLINE_SLICES'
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
		'starts on the paged interpreter once the platform has killed the site, with no refusal from us',
		async () => {
			const want = await renderOnce({ GROWTH_GOVERNOR: '0' });
			const got = await renderOnce(
				{ ELASTIC_TRIGGER: 'refusal', ELASTIC_FRAMES: '1024', KEEL_HEAVY_ROUTES: '1' },
				false,
				notePlatformKill
			);
			expect(got.refused, JSON.stringify(got.retry)).toBe(false);
			expect(got.retry).toMatchObject({ failed: 0, refused: {} });
			// the rebuild owed by a killed site starts paged too, so it counts beside the render
			expect(got.retry!.retried).toBeGreaterThan(0);
			expect(normal(got.html!)).toBe(normal(want.html!));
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

/** fixture cookies for two visitors; not credentials */
const COOKIE_A = 'cfw_fixture_a=alpha-1f9';
const COOKIE_B = 'cfw_fixture_b=bravo-7c2';
const FLAG_ON = {
	ELASTIC_TRIGGER: 'refusal',
	ELASTIC_FRAMES: '1024',
	KEEL_RENDER_JOB: '1',
	CONTINUATION_POLLS: '150000'
};
const FLAG_OFF = { ELASTIC_TRIGGER: 'refusal', ELASTIC_FRAMES: '1024' };

/** a fresh object installed under the settings given, as renderOnce installs one */
async function provision(
	site: ServeDo,
	vars: Record<string, string>
): Promise<SitePhpDurableObject> {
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
	syncGrowthCap(host);
	return host;
}

/**
 * Makes the flat render answer a governor refusal before PHP runs. Once refuses the first render
 * only, so the inline rerun succeeds; every refuses each render, as a page over the cap would.
 */
function refuseFlatRender(host: SitePhpDurableObject, every: boolean): void {
	const real = host.runJsonMaybeParked.bind(host);
	let first = true;
	host.runJsonMaybeParked = async (code: string) => {
		if (!every && !first) return real(code);
		first = false;
		await host.ensurePhp();
		host.effectBase = effectBase(host);
		// the governor drops the interpreter before it refuses; a resident one would be wrong for a cut
		if (every) host.dropInterpreter();
		throw new GrowthRefused(undefined, undefined, true);
	};
}

/** one front-page request through the serve route; a refusal answers 503 as fetch() does */
async function visit(host: SitePhpDurableObject, cookie: string) {
	const url = new URL(`https://do.local/?path=${PATH}`);
	try {
		const res = await serve(
			host,
			new Request(url, { headers: { cookie, accept: 'text/html' } }),
			url
		);
		return {
			status: res.status,
			body: await res.text(),
			headers: Object.fromEntries(res.headers) as Record<string, string>
		};
	} catch (e) {
		if (!(e instanceof GrowthRefused)) throw e;
		return { status: 503, body: '', headers: {} as Record<string, string> };
	}
}

describe('a refused visitor render built as a stepped job (KEEL_RENDER_JOB=1)', () => {
	it(
		'with the flag off, the refused render takes the inline rerun and starts no job',
		async () => {
			const arm = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_OFF);
				refuseFlatRender(host, false);
				const res = await visit(host, COOKIE_A);
				return {
					status: res.status,
					retry: (host as unknown as { serveRetry?: { retried: number } }).serveRetry,
					slot: host.metaGet(STEP_JOB_KEY),
					owner: host.metaGet(RENDER_JOB_KEY)
				};
			});
			expect(arm.status).toBe(200);
			expect(arm.retry?.retried).toBe(1);
			expect(arm.slot).toBeNull();
			expect(arm.owner).toBeNull();
		},
		REQUEST_TIMEOUT
	);

	it(
		'with the flag on, a refused POST takes the inline rerun and starts no job',
		async () => {
			const arm = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, false);
				const url = new URL(`https://do.local/?path=${PATH}`);
				let status = 0;
				try {
					const res = await serve(
						host,
						new Request(url, {
							method: 'POST',
							body: 'x=1',
							headers: {
								cookie: COOKIE_A,
								accept: 'text/html',
								'content-type': 'application/x-www-form-urlencoded'
							}
						}),
						url
					);
					status = res.status;
				} catch (e) {
					if (!(e instanceof GrowthRefused)) throw e;
					status = 503;
				}
				return {
					status,
					retry: (host as unknown as { serveRetry?: { retried: number } }).serveRetry,
					slot: host.metaGet(STEP_JOB_KEY),
					owner: host.metaGet(RENDER_JOB_KEY)
				};
			});
			expect(arm.slot).toBeNull();
			expect(arm.owner).toBeNull();
			expect(arm.retry?.retried).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'with the flag on, the same visitor gets a pending 503 and then the page the rerun answers',
		async () => {
			const control = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_OFF);
				refuseFlatRender(host, false);
				return visit(host, COOKIE_A);
			});
			const seen = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				const out: { status: number; body: string; headers: Record<string, string> }[] = [];
				for (let i = 0; i < 60; i++) {
					const res = await visit(host, COOKIE_A);
					out.push(res);
					if (res.headers['x-cfw-render-job'] !== 'pending') break;
				}
				return out;
			});
			expect(control.status).toBe(200);
			const first = seen[0]!;
			expect(first.status).toBe(200);
			expect(first.headers['x-cfw-render-job']).toBe('pending');
			expect(first.headers['x-cfw-loading']).toBe('1');
			expect(first.headers['retry-after']).toBeUndefined();
			expect(first.body).toContain('<meta http-equiv="refresh" content="2">');
			expect(seen.length, 'the job never cut').toBeGreaterThan(1);
			const last = seen.at(-1)!;
			expect(last.status, 'no 200 within 60 repeats').toBe(200);
			expect(normal(last.body)).toBe(normal(control.body));
		},
		REQUEST_TIMEOUT
	);

	it(
		'boots the paged interpreter at most once per request while its slices chain',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, {
					...FLAG_ON,
					KEEL_CHAIN_SLICES: '1',
					KEEL_CUT: 'stream'
				});
				refuseFlatRender(host, true);
				const requests: { boots: number; status: number; pending: boolean }[] = [];
				let res = { status: 0, body: '', headers: {} as Record<string, string> };
				for (let i = 0; i < 60; i++) {
					const before = host.bootCount ?? 0;
					res = await visit(host, COOKIE_A);
					requests.push({
						boots: (host.bootCount ?? 0) - before,
						status: res.status,
						pending: res.headers['x-cfw-render-job'] === 'pending'
					});
					if (!requests[requests.length - 1]!.pending) break;
				}
				return {
					requests,
					cuts: host.continuation?.cuts ?? 0,
					status: res.status
				};
			});
			const boots = out.requests.reduce((n, r) => n + r.boots, 0);
			console.log(
				'render-job boots',
				JSON.stringify({ requests: out.requests.length, boots, cuts: out.cuts })
			);
			// one flat refusal boot on the first request, then at most one paged boot per request
			expect(boots).toBeLessThanOrEqual(out.requests.length + 1);
			expect(out.status).toBe(200);
			expect(out.cuts).toBeGreaterThan(out.requests.length);
		},
		REQUEST_TIMEOUT
	);

	it(
		'saves the session a render job ran under, so a shown message is not shown again',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				const cookie = await loginJar(
					site,
					'admin',
					'cfw-Paged-Serve-Pass',
					'https://do.local'
				);
				const queued = () =>
					site.sql
						.exec(
							"SELECT COUNT(*) AS n FROM sessions WHERE uid = 1 AND instr(CAST(session AS TEXT), 'cfwprobemsg') > 0"
						)
						.toArray()[0]?.['n'];
				const queue = () =>
					site.sql.exec(
						'UPDATE sessions SET session = CAST(CAST(session AS TEXT) || ? AS BLOB) WHERE uid = 1',
						'_symfony_flashes|a:1:{s:6:"status";a:1:{i:0;s:11:"cfwprobemsg";}}'
					);
				const view = async () => {
					let res = await visit(host, cookie);
					for (let i = 0; i < 60 && res.headers['x-cfw-render-job'] === 'pending'; i++)
						res = await visit(host, cookie);
					return {
						status: res.status,
						shown: res.body.includes('cfwprobemsg'),
						left: queued()
					};
				};
				const env = site.env as unknown as Record<string, string>;
				queue();
				const flat = await view();
				host.dropInterpreter();
				queue();
				const cold = await view();
				queue();
				refuseFlatRender(host, true);
				env['KEEL_RENDER_JOB'] = '0';
				env['KEEL_INLINE_SLICES'] = '1';
				const paged = await view();
				delete env['KEEL_INLINE_SLICES'];
				env['KEEL_RENDER_JOB'] = '1';
				env['CONTINUATION_POLLS'] = '40000000';
				queue();
				const oneSlice = await view();
				env['CONTINUATION_POLLS'] = '150000';
				queue();
				return { flat, cold, paged, oneSlice, cut: await view() };
			});
			const ok = { status: 200, shown: true, left: 0 };
			expect({ ...out }).toEqual({ flat: ok, cold: ok, paged: ok, oneSlice: ok, cut: ok });
		},
		REQUEST_TIMEOUT
	);

	it(
		'a second visitor is refused, never sees the first visitor page, and never advances its job',
		async () => {
			const control = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_OFF);
				refuseFlatRender(host, false);
				return visit(host, COOKIE_A);
			});
			const marker = /<title>([^<]*)<\/title>/.exec(control.body)?.[1] ?? '';
			expect(marker).not.toBe('');
			const run = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				const first = await visit(host, COOKIE_A);
				let aVisits = 1;
				let aDone = false;
				let bVisits = 0;
				let crossings = 0;
				let moved = 0;
				const bStatuses: number[] = [];
				while (aVisits < 60 && !aDone) {
					for (let k = 0; k < 10; k++) {
						const slot = host.metaGet(STEP_JOB_KEY);
						const b = await visit(host, COOKIE_B);
						bVisits += 1;
						bStatuses.push(b.status);
						if (host.metaGet(STEP_JOB_KEY) !== slot) moved += 1;
						const loading = b.headers['x-cfw-loading'] === '1';
						if ((b.status === 200 && !loading) || b.body.includes(marker))
							crossings += 1;
					}
					const a = await visit(host, COOKIE_A);
					aVisits += 1;
					aDone = a.status === 200;
				}
				return {
					firstPending: first.headers['x-cfw-render-job'],
					bVisits,
					aVisits,
					aDone,
					moved,
					crossings,
					bStatuses
				};
			});
			expect(run.firstPending).toBe('pending');
			// the alarm carries the first job between requests, so it can finish after one round
			expect(
				run.bVisits,
				'the first job finished before the second visitor interleaved'
			).toBeGreaterThanOrEqual(10);
			// B waits on A's job as a loading page, which is a 200 navigation now, never a page of A's
			expect(run.bStatuses.every((s) => s === 200)).toBe(true);
			expect(run.moved, "the second visitor's requests moved the first job").toBe(0);
			expect(run.crossings, "the second visitor received the first visitor's page").toBe(0);
			expect(run.aDone).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'after a pending answer, no cfw_meta row and no job record holds the cookie',
		async () => {
			const scan = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				const res = await visit(host, COOKIE_A);
				const rows = host.sql.exec('SELECT k, v FROM cfw_meta').toArray() as unknown as {
					k: string;
					v: string;
				}[];
				return {
					pending: res.headers['x-cfw-render-job'],
					rows,
					owner: host.metaGet(RENDER_JOB_KEY),
					job: host.metaGet(STEP_JOB_KEY)
				};
			});
			expect(scan.pending).toBe('pending');
			expect(scan.owner, 'the owner record was not written').not.toBeNull();
			const haystack = [...scan.rows.map((r) => r.v), scan.owner ?? '', scan.job ?? ''].join(
				'\n'
			);
			expect(haystack).not.toContain(COOKIE_A);
			expect(haystack).not.toContain('alpha-1f9');
		},
		REQUEST_TIMEOUT
	);

	it(
		'a render job older than five minutes is abandoned by the next request',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				await visit(host, COOKIE_A);
				const job = JSON.parse(host.metaGet(STEP_JOB_KEY) ?? '{}') as Record<
					string,
					unknown
				>;
				const tampered = host.nowMs() - 10 * 60_000;
				host.metaSet(STEP_JOB_KEY, JSON.stringify({ ...job, startedAt: tampered }));
				const abandonedBefore = renderJobStats().abandoned;
				const second = await visit(host, COOKIE_B);
				const after = JSON.parse(host.metaGet(STEP_JOB_KEY) ?? '{}') as {
					startedAt?: number;
				};
				return {
					pending: second.headers['x-cfw-render-job'],
					abandoned: renderJobStats().abandoned - abandonedBefore,
					startedAt: after.startedAt,
					tampered
				};
			});
			expect(out.abandoned).toBe(1);
			expect(out.startedAt).not.toBe(out.tampered);
			expect(out.pending).toBe('pending');
		},
		REQUEST_TIMEOUT
	);

	it(
		'a step job of another name in the slot refuses the render and is left untouched',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				const other = JSON.stringify({
					name: 'token',
					plan: ['token'],
					next: 0,
					startedAt: host.nowMs()
				});
				host.metaSet(STEP_JOB_KEY, other);
				const foreignBefore = renderJobStats().foreign;
				const res = await visit(host, COOKIE_A);
				return {
					status: res.status,
					pending: res.headers['x-cfw-render-job'],
					slotBefore: other,
					slotAfter: host.metaGet(STEP_JOB_KEY),
					owner: host.metaGet(RENDER_JOB_KEY),
					foreign: renderJobStats().foreign - foreignBefore
				};
			});
			// observed on paisley: a foreign job in the slot answers this 503, not the loading page
			expect(out.status).toBe(503);
			expect(out.pending).toBeUndefined();
			expect(out.slotAfter).toBe(out.slotBefore);
			expect(out.owner).toBeNull();
			expect(out.foreign).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a CMS other than Drupal keeps the inline rerun and starts no job',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const host = await provision(site, FLAG_ON);
				refuseFlatRender(host, true);
				const target = site.env as unknown as Record<string, string | undefined>;
				await host.ensurePhp();
				target['CMS'] = 'wordpress';
				let refused = false;
				try {
					await fillOne(host, PATH, undefined, undefined, { cookie: COOKIE_A });
				} catch (e) {
					if (!(e instanceof GrowthRefused)) throw e;
					refused = true;
				} finally {
					delete target['CMS'];
				}
				return {
					refused,
					owner: host.metaGet(RENDER_JOB_KEY),
					slot: host.metaGet(STEP_JOB_KEY)
				};
			});
			expect(out.refused).toBe(true);
			expect(out.owner).toBeNull();
			expect(out.slot).toBeNull();
		},
		REQUEST_TIMEOUT
	);
});
