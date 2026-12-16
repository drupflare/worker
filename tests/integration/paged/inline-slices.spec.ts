import { describe, expect, it } from 'vitest';
import { runContinued } from '../../../src/do/continuation';
import { elasticConfig, rerunPagedAfterRefusal } from '../../../src/do/elastic';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { runSlicedInline } from '../../../src/do/heavy-routes';
import { elasticArm as unifiedArm } from '../../../src/runtime/elastic-binary';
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
		'KEEL_RERUN_GUARD'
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
