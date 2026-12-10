import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MYSQLI_FIX } from '../../../src/site/shims/mysqli-fix';
import { compare, nativePhp, runNative, runShim, type Target } from './harness';

/**
 * The shim against native mysqli, case by case, over the pinned MySQL in `docker/compose.yml`.
 * The password is the compose rig's local test value, overridable from the environment.
 */

const TARGET: Target = {
	host: '127.0.0.1',
	port: 3306,
	user: 'drupflare',
	password: process.env.DRUPFLARE_MYSQL_PASSWORD ?? 'drupflarepass',
	database: 'drupflare'
};
const SRC = process.env.DRUPFLARE_SRC ?? resolve(import.meta.dirname, '../../../../drupflare');

/** whether the native mysqli can reach the rig; without it nothing is compared */
const reachable = (): boolean =>
	nativePhp(
		[
			'-r',
			'exit(@new mysqli($argv[1], $argv[2], $argv[3], $argv[4], (int) $argv[5]) ? 0 : 1);',
			'--',
			TARGET.host,
			TARGET.user,
			TARGET.password,
			TARGET.database,
			String(TARGET.port)
		],
		{ stdio: 'ignore' }
	).status === 0;

describe.skipIf(!reachable())('mysqli shim against native mysqli', () => {
	it('answers every case of the corpus as native mysqli does', async () => {
		const native = runNative(TARGET);
		const shim = await runShim(TARGET, SRC);
		const summary = compare(native, shim).map((d) => [
			d.name,
			JSON.stringify(d.native?.slice(1)),
			JSON.stringify(d.shim?.slice(1))
		]);
		expect(summary).toEqual([]);
	}, 120_000);
});

/** the host php has no mysqli, so the global names the fragment declares are the shim's */
const hostHasMysqli = (): boolean =>
	spawnSync('php', ['-n', '-r', 'exit(extension_loaded("mysqli") ? 0 : 1);']).status === 0;

const PROCEDURAL = resolve(import.meta.dirname, 'procedural.php');

describe.skipIf(!reachable() || hostHasMysqli())(
	'procedural mysqli_* over the global fragment',
	() => {
		let dir = '';
		let shimScript = '';

		beforeAll(() => {
			dir = mkdtempSync(join(tmpdir(), 'mysqli-procedural-'));
			shimScript = join(dir, 'procedural.php');
			const body = readFileSync(PROCEDURAL, 'utf8').replace(/^<\?php\n/, '');
			writeFileSync(shimScript, `<?php ${MYSQLI_FIX}\n${body}`);
		});

		afterAll(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		it('answers every procedural call as native mysqli does', async () => {
			const native = runNative(TARGET, PROCEDURAL);
			const shim = await runShim(TARGET, SRC, shimScript);
			const summary = compare(native, shim).map((d) => [
				d.name,
				JSON.stringify(d.native?.slice(1)),
				JSON.stringify(d.shim?.slice(1))
			]);
			expect(summary).toEqual([]);
		}, 120_000);
	}
);
