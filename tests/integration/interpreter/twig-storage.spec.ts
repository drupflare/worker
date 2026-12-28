import { describe, expect, it } from 'vitest';
import { renderPage } from '../../../src/drupal/php/site';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * Compiled Twig kept in the site database (`CfwTwigStorage`), against the real interpreter.
 *
 * The filesystem is remounted on every boot, so each step drops the interpreter and asks whether
 * the next one compiled: `TwigPhpStorageCache::write()` is the only thing that sets a `twig:` cache
 * row, so clearing those first and counting after is the compile counter.
 */

const REQUEST_TIMEOUT = 900_000;
const PROBE = 'sites/default/files/cfw-probe.html.twig';

type Interp = ServeDo & { run: (code: string) => Promise<string>; dropInterpreter(): void };
type Seen = { inline: string; file: string; compiled: number; rows: number };

const render = (body: string) => `<?php
file_put_contents('/drupal/${PROBE}', '${body} {{ 1 + 1 }}');
$db = \\Drupal::database();
$db->delete('cache_default')->condition('cid', 'twig:%', 'LIKE')->execute();
$twig = \\Drupal::service('twig');
$out = [
  'inline' => (string) $twig->renderInline('cfw-inline {{ n }}', ['n' => 7]),
  'file' => $twig->load('${PROBE}')->render([]),
];
$out['compiled'] = (int) $db->query("SELECT COUNT(*) FROM {cache_default} WHERE cid LIKE 'twig:%'")->fetchField();
$out['rows'] = (int) $db->query('SELECT COUNT(*) FROM {cache_cfw_twig}')->fetchField();
echo json_encode($out);`;

const sql = (statement: string) => `<?php
\\Drupal::database()->query(${JSON.stringify(statement)});
echo '{}';`;

const INVALIDATE = `<?php
\\Drupal::service('twig')->invalidate();
$count = \\Drupal::database()->query('SELECT COUNT(*) FROM {cache_cfw_twig}')->fetchField();
echo json_encode(['rows' => (int) $count]);`;

function parse<T>(text: string): T {
	const at = text.indexOf('{');
	if (at < 0) throw new Error(`no JSON printed; PHP said: ${text.slice(0, 600)}`);
	return JSON.parse(text.slice(at)) as T;
}

describe('compiled Twig in the site database', () => {
	it(
		'compiles once per site, and refuses a row it cannot trust',
		async () => {
			const seen = await inObject(freshSite(), async (instance: ServeDo) => {
				const site = instance as Interp;
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const boot = async (php: string) => {
					site.dropInterpreter();
					await site.runJson(renderPage('/user/login'));
					return parse<Seen>(await site.run(php));
				};

				const first = await boot(render('v1'));
				const restored = await boot(render('v1'));
				await site.run(
					sql("UPDATE {cache_cfw_twig} SET code = REPLACE(code, 'v1', 'evil')")
				);
				const tampered = await boot(render('v1'));
				await site.run(sql("UPDATE {cache_cfw_twig} SET build = 'another'"));
				const otherBuild = await boot(render('v1'));
				const changed = await boot(render('v2'));
				const invalidated = parse<{ rows: number }>(await site.run(INVALIDATE));
				const rebuilt = await boot(render('v3'));
				return { first, restored, tampered, otherBuild, changed, invalidated, rebuilt };
			});
			console.log(`[twig-storage] ${JSON.stringify(seen)}`);

			expect(seen.first).toMatchObject({ inline: 'cfw-inline 7', file: 'v1 2', compiled: 2 });
			expect(seen.restored).toMatchObject({ file: 'v1 2', compiled: 0 });
			expect(seen.restored.rows).toBe(seen.first.rows);
			// only the file template held the text, so only it was altered and recompiled
			expect(seen.tampered).toMatchObject({ file: 'v1 2', compiled: 1 });
			expect(seen.otherBuild).toMatchObject({ file: 'v1 2', compiled: 2 });
			expect(seen.changed).toMatchObject({ file: 'v2 2', compiled: 1 });
			expect(seen.invalidated.rows).toBe(0);
			expect(seen.rebuilt).toMatchObject({ file: 'v3 2', compiled: 2 });
		},
		REQUEST_TIMEOUT
	);
});
