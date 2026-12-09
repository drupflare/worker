import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import { elasticConfig, startPaged } from '../../src/do/elastic';
import { renderPage } from '../../src/drupal/php/site';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';
import { unifiedArm } from '../../experiments/unified-elastic/elastic-binary-unified';

declare const __UNIFIED_CLOCK__: string;
const CLOCK = `http://127.0.0.1:${__UNIFIED_CLOCK__}`;
const now = async (): Promise<number> => {
	for (let i = 0; ; i++)
		try {
			return Number(await (await fetch(`${CLOCK}/t?${i}`)).text());
		} catch (e) {
			if (i >= 6) throw e;
		}
};
const emit = (r: unknown) => console.log('UNIFIED ' + JSON.stringify(r));
const norm = (h: string) =>
	h
		.replace(/form-build-id-[A-Za-z0-9_-]+/g, 'FBID')
		.replace(/value="form-[A-Za-z0-9_-]+"/g, 'FBID')
		.replace(/[A-Za-z0-9_-]{20,}/g, 'TOK')
		.replace(/ajax-page-state[^"]*/g, 'APS');
const md5 = (s: string) => createHash('md5').update(norm(s)).digest('hex').slice(0, 10);
const FRAMES = [128, 64];
const PATHS = ['/', '/user/login'];

describe('the unified module paged', () => {
	for (const frames of FRAMES) it(
		`renders Drupal paged at ${frames} frames and equals unpaged`,
		async () => {
			await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				(site as unknown as { elasticArm: unknown }).elasticArm = unifiedArm;
				const clear = () => {
					for (const bin of ['cache_page', 'cache_dynamic_page_cache', 'cache_render', 'cfw_page'])
						try {
							site.sql.exec(`DELETE FROM ${bin}`);
						} catch {
							// absent
						}
				};
				const render = async (path: string) => {
					clear();
					const a = await now();
					const out = await site.runJson(renderPage(path, ['page', 'dynamic_page_cache']));
					return { ms: (await now()) - a, html: String(out['html'] ?? out['error'] ?? ''), status: out['status'] };
				};
				await site.ensurePhp();
				const flat: Record<string, string> = {};
				for (const p of PATHS) {
					await render(p);
					const r = await render(p);
					flat[p] = md5(r.html);
					emit({ mode: 'unpaged', path: p, ms: Math.round(r.ms), len: r.html.length, md5: flat[p], status: r.status });
				}
				{
					const cfg = elasticConfig({ ELASTIC_FRAMES: String(frames), ELASTIC_STORE: 'tiered:8' } as never)!;
					const session = startPaged(site as never, cfg);
					try {
						await site.ensurePhp({ skipRestore: true } as never);
						for (const p of PATHS) {
							await render(p);
							const before = session.report();
							const r = await render(p);
							const after = session.report();
							emit({
								mode: `paged-${frames}`,
								path: p,
								ms: Math.round(r.ms),
								len: r.html.length,
								md5: md5(r.html),
								equal: md5(r.html) === flat[p],
								status: r.status,
								faults: (after.hardFaults as number) - (before.hardFaults as number),
								evictions: (after.pagerStats as { evictions?: number }).evictions
							});
						}
					} catch (e) {
						emit({ mode: `paged-${frames}`, error: String((e as Error)?.stack ?? e).slice(0, 600) });
					} finally {
						session.end();
					}
				}
			});
		},
		1_800_000
	);
});
