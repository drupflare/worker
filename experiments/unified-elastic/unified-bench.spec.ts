import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import { drupalOp, renderPage } from '../../src/drupal/php/site';
import { digestTables } from '../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

/**
 * One arm of the unified-interpreter Drupal measurement: the module is chosen by the vitest config
 * (UNIFIED_WASM, UNIFIED_GLUE), so this file only drives and prints. Run it once per arm per round.
 * Wall time comes from a node clock server because workerd's clock is frozen across synchronous PHP.
 */
declare const __UNIFIED_ARM__: string;
declare const __UNIFIED_CLOCK__: string;
declare const __UNIFIED_SITES__: number;
declare const __UNIFIED_TABLE__: number;

const CLOCK = `http://127.0.0.1:${__UNIFIED_CLOCK__}`;
const PASS = 'cfw-Unified-5512-pass';
const N = 8;
const emit = (r: unknown) => console.log('UNIFIED ' + JSON.stringify(r));

async function now(): Promise<number> {
	return Number(await (await fetch(`${CLOCK}/t`)).text());
}

const norm = (html: string) =>
	html
		.replace(/form-build-id-[A-Za-z0-9_-]+/g, 'FBID')
		.replace(/value="form-[A-Za-z0-9_-]+"/g, 'FBID')
		.replace(/(data-drupal-selector="[a-z-]+)-[A-Za-z0-9_-]{20,}"/g, '$1-RND"')
		.replace(/ajax-page-state[^"]*/g, 'APS')
		.replace(/csrf_token=[A-Za-z0-9_-]+/g, 'CSRF')
		.replace(/"csrfToken":"[^"]+"/g, '"csrfToken":"X"');
const md5 = (s: string) => createHash('md5').update(norm(s)).digest('hex').slice(0, 10);

async function save(name: string, bytes: Uint8Array) {
	await fetch(`${CLOCK}/save?name=${name}`, { method: 'POST', body: bytes });
}

describe('unified interpreter, one Drupal arm', () => {
	it(
		`renders and flushes on ${__UNIFIED_ARM__}`,
		async () => {
			await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				await site.fetch(
					new Request('https://do.local/__firstrun', {
						method: 'POST',
						body: JSON.stringify({ adminPass: PASS, siteName: 'Unified' }),
						headers: { 'content-type': 'application/json' }
					})
				);
				const t0 = await now();
				const php = await site.ensurePhp();
				emit({ arm: __UNIFIED_ARM__, phase: 'boot', ms: Math.round(((await now()) - t0) * 10) / 10 });
				const memory = php.binary.wasmMemory;
				const counters = () =>
					__UNIFIED_SITES__ > 0 && memory
						? new Uint8Array(
								memory.buffer.slice(
									__UNIFIED_TABLE__,
									__UNIFIED_TABLE__ + 4 * __UNIFIED_SITES__
								)
							)
						: undefined;

				const snaps: [string, Uint8Array | undefined][] = [['s-pre', counters()]];
				const login = await site.runJson(
					renderPage('/user/login', [], false, {
						method: 'POST',
						body: `name=admin&pass=${encodeURIComponent(PASS)}&form_id=user_login_form&op=Log+in`,
						contentType: 'application/x-www-form-urlencoded',
						cookie: ''
					})
				);
				const lines = Array.isArray(login['setCookie']) ? (login['setCookie'] as string[]) : [];
				const cookie = (lines.find((l) => /^S?SESS/.test(l)) ?? '').split(';')[0] ?? '';

				const clearBins = () => {
					for (const bin of ['cache_page', 'cache_dynamic_page_cache', 'cache_render', 'cfw_page']) {
						try {
							site.sql.exec(`DELETE FROM ${bin}`);
						} catch {
							// the bin does not exist yet
						}
					}
				};
				const render = async (path: string, authed: boolean) => {
					clearBins();
					const a = await now();
					const out = await site.runJson(
						renderPage(path, ['page', 'dynamic_page_cache'], false, authed ? { cookie } : {})
					);
					const b = await now();
					return { ms: b - a, html: String(out['html'] ?? out['error'] ?? ''), status: out['status'] };
				};

				snaps.push(['s-login', counters()]);
				const routes: [string, boolean][] = [
					['/', false],
					['/user/login', false],
					['/user/register', false],
					['/admin/content', true],
					['/admin/reports/status', true],
					['/node/add', true],
					['/admin/appearance', true]
				];
				for (const [path, authed] of routes) {
					await render(path, authed);
					const runs = [];
					for (let i = 0; i < N; i++) runs.push(await render(path, authed));
					emit({
						arm: __UNIFIED_ARM__,
						phase: 'render',
						path,
						ms: runs.map((r) => Math.round(r.ms * 10) / 10),
						status: runs[0]!.status,
						len: runs[0]!.html.length,
						md5: runs.map((r) => md5(r.html)).filter((v, i, a) => a.indexOf(v) === i)
					});
					snaps.push([`s-${path.replace(/\W+/g, '_')}`, counters()]);
				}
				for (const [name, php] of [
					['s-cron', 'drupal_cron_run(); $out["ran"] = true;'],
					[
						's-node-save',
						'$t = array_key_first(\\Drupal::entityTypeManager()->getStorage("node_type")->loadMultiple()); $n = \\Drupal\\node\\Entity\\Node::create(["type" => $t, "title" => "census " . time(), "status" => 1]); $n->save(); $out["nid"] = $n->id(); $out["type"] = $t;'
					]
				] as const) {
					await site.runJson(drupalOp(php));
					snaps.push([name, counters()]);
				}
				const f0 = await now();
				const flush = await site.runJson(
					drupalOp('drupal_flush_all_caches(); $out["flushed"] = true;')
				);
				const f1 = await now();
				snaps.push(['s-flush', counters()]);
				const digest = digestTables(site);
				emit({
					arm: __UNIFIED_ARM__,
					phase: 'flush',
					ms: Math.round((f1 - f0) * 10) / 10,
					ok: flush['flushed'] === true,
					digest: createHash('md5').update(JSON.stringify(digest)).digest('hex').slice(0, 10)
				});
				const g0 = await now();
				const after = await render('/', false);
				emit({
					arm: __UNIFIED_ARM__,
					phase: 'after-flush',
					ms: Math.round((((await now()) - g0)) * 10) / 10,
					len: after.html.length,
					md5: md5(after.html)
				});
				for (const [name, bytes] of snaps) if (bytes) await save(`${__UNIFIED_ARM__}-${name}.bin`, bytes);
			});
		},
		1_800_000
	);
});
