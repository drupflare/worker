import { describe, expect, it, vi } from 'vitest';
import { runContinued } from '../../../src/do/continuation';
import { elasticConfig, rerunPagedAfterRefusal } from '../../../src/do/elastic';
import { GrowthRefused, syncGrowthCap } from '../../../src/do/growth/cap';
import {
	learnedHeavy,
	notePlatformKill,
	renderHeavyPaged,
	runSlicedInline
} from '../../../src/do/heavy-routes';
import { KEEL_DEFAULTS } from '../../../src/do/keel-switch';
import { elasticArm as unifiedArm } from '../../../src/runtime/elastic-binary';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

/** pure PHP with no writes, so the cuts fall where the poll budget puts them and nothing else */
const LOOP = `<?php
$h = 'seed'; $acc = 0;
for ($i = 0; $i < 20000; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h]);
`;

const PAGED = { ELASTIC_TRIGGER: 'always', ELASTIC_FRAMES: '64', ELASTIC_STORE: 'tiered:1' };

/** the settings of one run; the env object is shared across objects, so a run clears what the last set */
function setup(site: ServeDo, vars: Record<string, string>, paged = true) {
	site.ensureServeTables();
	const target = site.env as unknown as Record<string, string | undefined>;
	for (const k of [
		...Object.keys(PAGED),
		'CONTINUATION_POLLS',
		'KEEL_INLINE_SLICES',
		'KEEL_INLINE_MAX_SLICES',
		'KEEL_INLINE_MAX_MS',
		'KEEL_CUT',
		...Object.keys(HARD)
	])
		delete target[k];
	Object.assign(target, vars);
	(site as { elasticArm?: unknown }).elasticArm = paged ? unifiedArm : undefined;
}

/** the checkpoint tables a run left live; a finished or stopped run renames them to `_retired_` */
const liveTables = (site: ServeDo) =>
	site.sql
		.exec(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cfw_cont%' AND name NOT LIKE '%\\_retired\\_%' ESCAPE '\\' ORDER BY name"
		)
		.toArray()
		.map((r) => String(r['name']));

describe('a program run in inline slices', () => {
	it(
		'finishes a program that needs several cuts with the reply the flat run gives',
		async () => {
			const want = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, {}, false);
				await site.ensurePhp();
				return site.runJson(LOOP);
			});
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, { ...PAGED, CONTINUATION_POLLS: '20000' });
				const config = elasticConfig(site.env as never)!;
				let cuts = 0;
				const reply = await runSlicedInline(site as never, LOOP, config, {
					continued: async (host, step) => {
						const ran = await runContinued(host, step);
						if (ran?.state === 'cut') cuts += 1;
						return ran;
					}
				});
				return { reply, cuts, live: liveTables(site) };
			});
			expect(got.cuts, 'the program did not cut').toBeGreaterThanOrEqual(2);
			expect(got.reply).toEqual(want);
			expect(got.live).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'stops at KEEL_INLINE_MAX_SLICES and retires the checkpoint it wrote',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, {
					...PAGED,
					CONTINUATION_POLLS: '100000',
					KEEL_INLINE_MAX_SLICES: '1'
				});
				const config = elasticConfig(site.env as never)!;
				const stopped = await runSlicedInline(site as never, LOOP, config).then(
					() => undefined,
					(e: unknown) => e
				);
				return { stopped, live: liveTables(site) };
			});
			expect(got.stopped).toMatchObject({ reason: 'slices' });
			expect(got.live).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'answers a refused render from the program text when KEEL_INLINE_SLICES is on',
		async () => {
			const want = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, {}, false);
				await site.ensurePhp();
				return site.runJson(LOOP);
			});
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, { ...PAGED, CONTINUATION_POLLS: '100000', KEEL_INLINE_SLICES: '1' });
				const refusal = new GrowthRefused(undefined, new Error('cap'), true, true);
				return rerunPagedAfterRefusal(
					site as never,
					refusal,
					'refusal',
					async () => {
						throw new Error('the render must not run when the program is sliced');
					},
					'/inline-probe',
					true,
					() => LOOP
				);
			});
			expect(got).toEqual(want);
		},
		REQUEST_TIMEOUT
	);
});

/** holds 160 MiB of strings at once, far past what a flat run may keep in linear memory */
const BIG = `<?php
$a = [];
for ($i = 0; $i < 160; $i++) $a[] = str_repeat(chr(65 + $i % 26), 1048576);
$n = 0;
foreach ($a as $s) $n += strlen($s);
echo json_encode(['ok' => true, 'bytes' => $n, 'last' => substr($a[159], -1)]);
`;

const MIB = 1_048_576;

/** the shipped Keel settings, under a flat cap that the program cannot fit */
const HARD = { ...KEEL_DEFAULTS, KEEL_TRACE: '1', GROWTH_CAP_BYTES: String(96 * MIB) };

describe('a program too big for linear memory, on a site the platform killed', () => {
	it(
		'completes on Keel with linear memory held at 64 MiB, and is refused flat',
		async () => {
			// paged first: the shared memory never shrinks, so a flat attempt before it would grow it
			const log = vi.spyOn(console, 'log');
			const paged = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, HARD);
				const host = site as never as SitePhpDurableObject;
				notePlatformKill(host);
				expect(learnedHeavy(host, '/big')).toBe(true);
				const run = () => host.runJsonMaybeParked(BIG);
				return renderHeavyPaged(host, '/big', run, run, () => BIG);
			});
			expect(paged).toEqual({ ok: true, bytes: 160 * MIB, last: 'D' });
			const physical = log.mock.calls
				.map((c) => String(c[0]))
				.filter((l) => l.includes('"at":"paged-built"'))
				.map(
					(l) =>
						(JSON.parse(l.slice('keel: '.length)) as { physicalBytes: number })
							.physicalBytes
				);
			log.mockRestore();
			expect(physical.length, 'no paged session ran').toBeGreaterThan(0);
			expect(Math.max(...physical)).toBeLessThanOrEqual(64 * MIB);

			const flat = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, HARD, false);
				await site.ensurePhp();
				syncGrowthCap(site as never);
				return site.runJson(BIG).then(
					() => 'ran',
					(e: unknown) => (e as Error).name
				);
			});
			expect(flat).toBe('GrowthRefused');
		},
		REQUEST_TIMEOUT
	);
});

/** a LOOP that also sets a top-level variable, which a later visitor must not see */
const SECRET = LOOP.replace('$h = ', "$secret = 'visitor-a'; $h = ");

/** what a later visitor's render sees of an earlier one's top-level variables */
const PROBE = `<?php
echo json_encode(['ok' => true, 'seen' => isset($secret)]);
`;

/** boots the object has taken, from its own counter */
const bootsOf = (site: ServeDo) => (site as { bootCount?: number }).bootCount ?? 0;

describe('the paged session across the cuts of one render', () => {
	const KEPT = { ...PAGED, KEEL_CUT: 'stream', CONTINUATION_POLLS: '20000' };

	it(
		'boots once for a render with several cuts, and answers what the flat run answers',
		async () => {
			const want = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, {}, false);
				await site.ensurePhp();
				return site.runJson(LOOP);
			});
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, KEPT);
				const config = elasticConfig(site.env as never)!;
				let cuts = 0;
				const before = bootsOf(site);
				const reply = await runSlicedInline(site as never, LOOP, config, {
					continued: async (host, step) => {
						const ran = await runContinued(host, step);
						if (ran?.state === 'cut') cuts += 1;
						return ran;
					}
				});
				return { reply, cuts, boots: bootsOf(site) - before, live: liveTables(site) };
			});
			expect(got.cuts, 'the program did not cut').toBeGreaterThanOrEqual(2);
			expect(got.reply).toEqual(want);
			expect(got.boots, 'boots for one render').toBe(1);
			expect(got.live).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'leaves nothing for the next visitor after a render that finishes',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, KEPT);
				const config = elasticConfig(site.env as never)!;
				await runSlicedInline(site as never, SECRET, config);
				const before = bootsOf(site);
				const reply = await runSlicedInline(site as never, PROBE, config);
				return { reply, boots: bootsOf(site) - before };
			});
			expect(got.reply).toEqual({ ok: true, seen: false });
			expect(got.boots, 'the next visitor booted its own interpreter').toBeGreaterThanOrEqual(
				1
			);
		},
		REQUEST_TIMEOUT
	);

	it(
		'leaves nothing for the next visitor after a render that throws between cuts',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				setup(site, KEPT);
				const config = elasticConfig(site.env as never)!;
				let cuts = 0;
				const failed = await runSlicedInline(site as never, SECRET, config, {
					continued: async (host, step) => {
						const ran = await runContinued(host, step);
						if (ran?.state === 'cut' && ++cuts === 2)
							throw new Error('visitor-a fails');
						return ran;
					}
				}).then(
					() => undefined,
					(e: unknown) => (e as Error).message
				);
				const before = bootsOf(site);
				const reply = await runSlicedInline(site as never, PROBE, config);
				return {
					failed,
					cuts,
					reply,
					boots: bootsOf(site) - before,
					live: liveTables(site)
				};
			});
			expect(got.cuts, 'the program did not cut twice').toBeGreaterThanOrEqual(2);
			expect(got.failed).toBe('visitor-a fails');
			expect(got.reply).toEqual({ ok: true, seen: false });
			expect(got.boots, 'the next visitor booted its own interpreter').toBeGreaterThanOrEqual(
				1
			);
			expect(got.live).toEqual([]);
		},
		REQUEST_TIMEOUT
	);
});
