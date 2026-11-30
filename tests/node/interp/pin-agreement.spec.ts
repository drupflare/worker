import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ARCHIVED } from '../../../scripts/cdn/backup.ts';
import { PIN_PATH, type InterpreterPin } from '../../../scripts/fetch/interpreter.ts';

/** the two places that pin the shipping interpreter, held to each other; they drifted twice */

const pin: InterpreterPin = JSON.parse(readFileSync(resolve(process.cwd(), PIN_PATH), 'utf8'));
const mirrored = ARCHIVED.filter((e) => e.mirrors?.startsWith('.interp/'));

describe('interp.lock.json against cdn-manifest.json', () => {
	it('mirrors at least the wasm and its glue', () => {
		expect(mirrored.map((e) => e.mirrors).sort()).toEqual([
			'.interp/php8.5-worker.mjs',
			'.interp/php8.5.wasm'
		]);
	});

	it.each(mirrored)('agrees on $mirrors', (entry) => {
		const pinned = pin.files.find((f) => f.path === entry.mirrors);
		expect(
			pinned,
			`${entry.mirrors} is mirrored from the CDN but absent from ${PIN_PATH}`
		).toBeDefined();
		// NAMED, because a bare sha mismatch here reads as a corrupt file and is almost always a
		// half-finished interpreter bump. The proposal moves `interp.lock.json` alone; the bytes it
		// names still have to be published, or `cdn/restore-artifacts.ts` hands every clean checkout and
		// every CI run the PREVIOUS binary and the two files disagree forever
		const remedy =
			`${entry.mirrors}: ${PIN_PATH} names ${String(pinned?.sha256).slice(0, 12)} and ` +
			`cdn-manifest.json names ${entry.sha256.slice(0, 12)}. An interpreter bump is two ` +
			'steps: `bun run backup:cdn` publishes the new bytes, `bun run backup:manifest` ' +
			'rewrites this manifest, and both land with the pin.';
		expect(pinned?.sha256, remedy).toBe(entry.sha256);
		expect(pinned?.bytes, remedy).toBe(entry.bytes);
	});

	it('names the variant in the CDN key, so the ABI is readable from either file', () => {
		for (const entry of mirrored) {
			expect(entry.key, entry.key).toContain(`static-${pin.variant}/`);
		}
	});

	it('pins the variant the fetch script actually fetches', () => {
		const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
		const cmd = String(pkg.scripts?.['fetch:interp85'] ?? '');
		expect(
			cmd,
			'fetch:interp85 would overwrite the shipping binary with another variant'
		).toContain(` ${pin.variant} `);
	});
});

describe('the update pipeline delivers the variant that ships', () => {
	const phasmBuild = resolve(process.cwd(), '../phasm/.github/workflows/build.yml');

	it('defaults the manual run to the pinned variant', () => {
		const workflow = readFileSync(
			resolve(process.cwd(), '.github/workflows/interpreter.yml'),
			'utf8'
		);
		const fallback = /variant:\n(?:\s+.*\n)*?\s+default: (\S+)/.exec(workflow)?.[1];
		expect(fallback).toBe(pin.variant);
	});

	// phasm is a sibling checkout: absent in CI, where this is skipped rather than passed
	it.skipIf(!existsSync(phasmBuild))(
		'is announced by phasm, whose CONSUMER_VARIANTS names the pin',
		() => {
			const consumed =
				/CONSUMER_VARIANTS: (.+)/.exec(readFileSync(phasmBuild, 'utf8'))?.[1] ?? '';
			expect(
				consumed.trim().split(/\s+/),
				'interpreter.yml skips a variant that is not pinned'
			).toContain(pin.variant);
		}
	);
});

describe('the pinned bytes are the bytes on disk', () => {
	const have = pin.files.every((f) => existsSync(resolve(process.cwd(), f.path)));

	it.skipIf(!have).each(pin.files)('$path is $bytes bytes', (file) => {
		expect(readFileSync(resolve(process.cwd(), file.path)).byteLength).toBe(file.bytes);
	});

	/**
	 * The control for the skip above, and it used to assert the WRONG thing.
	 *
	 * It read "no `.interp/php8.5.wasm`", which was true of a clean checkout and false in CI, where
	 * `bun install` restores the interpreter from the CDN. A PARTIAL restore -- the wasm present and
	 * a sibling missing -- makes `have` false with the wasm on disk, so the control failed on a
	 * machine that was doing exactly what it should. What it is really guarding is that the skip is
	 * honest: something the pin names is absent.
	 */
	it.skipIf(have)('skips only because a pinned file is missing', () => {
		const absent = pin.files.filter((f) => !existsSync(resolve(process.cwd(), f.path)));
		expect(absent.length, 'the suite skipped with every pinned file present').toBeGreaterThan(
			0
		);
	});
});
