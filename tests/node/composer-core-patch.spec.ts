import { describe, expect, it } from 'vitest';
import { applyCorePatch, packRewrite } from '../../src/ops/composer/core-patch';

const diff = (path: string, from: string, to: string, header = `a/core/${path}`) =>
	[
		`diff --git ${header} b/core/${path}`,
		`--- ${header}`,
		`+++ b/core/${path}`,
		'@@ -1 +1 @@',
		`-${from}`,
		`+${to}`,
		''
	].join('\n');

const shipped = (files: Record<string, string>) => async (path: string) => files[path];

const BIGPIPE = 'modules/big_pipe/src/Render/BigPipe.php';

describe('core patches', () => {
	it('reads each file at the shipped version and applies the hunks', async () => {
		const got = await applyCorePatch(
			new Map(),
			diff('lib/A.php', 'old', 'new'),
			2,
			shipped({ 'lib/A.php': 'old\n' })
		);
		expect(got).toMatchObject({ ok: true, changed: ['lib/A.php'], unserved: [] });
		expect(got.ok && got.files.get('lib/A.php')).toBe('new\n');
	});

	it('leaves tests out as not needed and reports static files it cannot serve', async () => {
		const got = await applyCorePatch(
			new Map(),
			diff('modules/a/tests/src/T.php', 'x', 'y') + diff('misc/a.js', 'x', 'y'),
			2,
			shipped({})
		);
		expect(got).toMatchObject({
			ok: true,
			changed: [],
			unserved: ['core/misc/a.js'],
			notNeeded: ['core/modules/a/tests/src/T.php']
		});
	});

	it('refuses a missing file and a hunk that does not match', async () => {
		const run = (path: string, files: Record<string, string>) =>
			applyCorePatch(new Map(), diff(path, 'old', 'new'), 2, shipped(files));
		expect(await run('lib/Missing.php', {})).toMatchObject({ ok: false });
		expect(await run('lib/A.php', { 'lib/A.php': 'other\n' })).toMatchObject({ ok: false });
	});

	it('patches a file the pack rewrote upstream, and the pack rewrite ports its Fibers after', async () => {
		const upstream = '$fiber = new \\Fiber(fn () => 1); // old\n';
		const got = await applyCorePatch(
			new Map(),
			diff(
				BIGPIPE,
				'$fiber = new \\Fiber(fn () => 1); // old',
				'$fiber = new \\Fiber(fn () => 2); // new'
			),
			2,
			shipped({ [BIGPIPE]: upstream })
		);
		expect(got).toMatchObject({ ok: true, changed: [BIGPIPE] });
		expect(got.ok && packRewrite(BIGPIPE, got.files.get(BIGPIPE) as string)).toBe(
			'$fiber = new \\PhpWasmSyncFiber(fn () => 2); // new\n'
		);
	});

	it('fails by name when a line the pack rewrite anchors on has moved', async () => {
		const path = 'includes/batch.inc';
		const got = await applyCorePatch(
			new Map(),
			diff(path, 'old', 'new'),
			2,
			shipped({ [path]: 'old\n' })
		);
		expect(got).toMatchObject({ ok: false });
		expect(got.ok === false && got.reason).toContain('moved in core/includes/batch.inc');
	});

	it('ports call_user_func in a namespaced core file and is idempotent', () => {
		const path = 'modules/x/src/X.php';
		const once = packRewrite(path, 'namespace Drupal\\x;\n$a = call_user_func($f);\n');
		expect(once).toBe('namespace Drupal\\x;\n$a = \\call_user_func($f);\n');
		expect(packRewrite(path, once)).toBe(once);
	});
});
