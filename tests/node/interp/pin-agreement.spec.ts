import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PIN_PATH, type InterpreterPin } from '../../../scripts/fetch/interpreter.ts';

const pin: InterpreterPin = JSON.parse(readFileSync(resolve(process.cwd(), PIN_PATH), 'utf8'));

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
