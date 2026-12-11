import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import lock from '../../../config/unified.lock.json';
import { elasticConfig, startPaged } from '../../../src/do/elastic';
import { renderPage } from '../../../src/drupal/php/site';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const CACHE_BINS = ['cache_page', 'cache_dynamic_page_cache', 'cache_render', 'cfw_page'];
const PATHS = ['/', '/user/login'];

const norm = (h: string) =>
	h
		.replace(/form-build-id-[A-Za-z0-9_-]+/g, 'FBID')
		.replace(/value="form-[A-Za-z0-9_-]+"/g, 'FBID')
		.replace(/[A-Za-z0-9_-]{20,}/g, 'TOK')
		.replace(/ajax-page-state[^"]*/g, 'APS');
const digest = (html: string) => createHash('md5').update(norm(html)).digest('hex');

describe('the default build carries the unified module as its paged arm', () => {
	it('is the module and source the lock pins', () => {
		expect(elasticArm).toBeDefined();
		expect(elasticArm!.layout.moduleSha256).toBe(lock.module.sha256);
		expect(elasticArm!.layout.sourceSha256).toBe(lock.source.sha256);
	});
});

describe('the unified module paged', () => {
	for (const frames of [128, 64])
		it(`renders Drupal paged at ${frames} frames and equals unpaged`, async () => {
			await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const clear = () => {
					for (const bin of CACHE_BINS)
						try {
							site.sql.exec(`DELETE FROM ${bin}`);
						} catch {
							// the bin is absent in this build
						}
				};
				const render = async (path: string) => {
					clear();
					const out = await site.runJson(
						renderPage(path, ['page', 'dynamic_page_cache'])
					);
					return String(out['html'] ?? out['error'] ?? '');
				};
				await site.ensurePhp();
				const flat: Record<string, string> = {};
				for (const p of PATHS) {
					await render(p);
					flat[p] = digest(await render(p));
				}
				const cfg = elasticConfig({
					ELASTIC_FRAMES: String(frames),
					ELASTIC_STORE: 'tiered:8'
				} as never)!;
				const session = startPaged(site as never, cfg);
				try {
					await (
						site as unknown as {
							ensurePhp(o: { skipRestore: boolean }): Promise<unknown>;
						}
					).ensurePhp({ skipRestore: true });
					for (const p of PATHS) {
						await render(p);
						expect(digest(await render(p))).toBe(flat[p]);
					}
					expect(Number(session.report().hardFaults)).toBeGreaterThan(0);
				} finally {
					session.end();
				}
			});
		}, 1_800_000);
});
