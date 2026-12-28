import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	assertSeamImports,
	buildPin,
	type FetchResult
} from '../../../scripts/fetch/interpreter.ts';

/**
 * The interpreter update lane fetches 12 MB of unreviewable binary and packs it, so everything it
 * can get wrong SILENTLY is checked here.
 *
 * A fetch for the wrong PHP version writes files the aliased seam does not import, so on a hydrated
 * tree the bundle builds, the size gate passes, and what was measured is the incumbent.
 *
 * Node lane: it reads the filesystem.
 */

const temps: string[] = [];
function fixture(): string {
	const dir = mkdtempSync(join(tmpdir(), 'interp-spec-'));
	temps.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/**
 * A checkout whose canonical config aliases a seam importing the 8.5 interpreter.
 *
 * THE RAW SEAM, because that is what `wrangler.jsonc` aliases and `assertSeamImports` reads. This
 * modelled the brotli one and so asserted a guard the canonical config can never satisfy: the raw
 * seam imports no frame, so requiring one refused every fetch and `bun run build:wasm` could not
 * complete.
 */
function checkout(): string {
	const root = fixture();
	mkdirSync(join(root, 'src/runtime'), { recursive: true });
	writeFileSync(
		join(root, 'wrangler.jsonc'),
		'{ "alias": { "./runtime/php-binary.js": "./src/runtime/php-binary-raw.ts" } }'
	);
	writeFileSync(
		join(root, 'src/runtime/php-binary-raw.ts'),
		[
			"import PHPFactory from '../../.interp/php8.5-worker.tuned.mjs';",
			"import wasmModule from '../../.interp/php8.5.tuned.wasm';",
			'export { PHPFactory, wasmModule };'
		].join('\n')
	);
	return root;
}

function result(phpVersion: string, overrides: Partial<FetchResult> = {}): FetchResult {
	return {
		wasm: `.interp/php${phpVersion}.wasm`,
		glue: `.interp/php${phpVersion}-worker.mjs`,
		frame: `.interp/php${phpVersion}.wasm.br`,
		raw: 12_218_393,
		packed: 2_659_133,
		artifactId: '4102938475',
		...overrides
	};
}

describe('the pin is the only reviewable part of an interpreter bump', () => {
	it('content-addresses every file and records which artifact produced them', () => {
		const root = fixture();
		mkdirSync(join(root, '.interp'), { recursive: true });
		writeFileSync(join(root, '.interp/php8.5.wasm'), 'wasm');
		writeFileSync(join(root, '.interp/php8.5-worker.mjs'), 'glue');
		writeFileSync(join(root, '.interp/php8.5.wasm.br'), 'frame');

		const paths = result('8.5', {
			wasm: join(root, '.interp/php8.5.wasm'),
			glue: join(root, '.interp/php8.5-worker.mjs'),
			frame: join(root, '.interp/php8.5.wasm.br')
		});
		const pin = buildPin(paths, 'control85', '8.5', 'drupflare/phasm');

		expect(pin.name).toBe('drupflare-interpreter-pin');
		expect(pin.version).toBe(2);
		expect(pin.variant).toBe('control85');
		expect(pin.phpVersion).toBe('8.5');
		expect(pin.artifactId).toBe('4102938475');
		expect(pin.frame).toEqual({ raw: 12_218_393, packed: 2_659_133 });
		// the DOWNLOAD only. A frame is packed from the wasm on this machine, so its bytes are
		// already determined by the entry beside it, and pinning it left the file naming a
		// `.wasm.zst` compressed from a binary two seam switches ago
		expect(pin.files).toHaveLength(2);
		for (const file of pin.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(pin.files.map((f) => `${f.path.split('/').pop()}:${f.bytes}`)).toEqual([
			'php8.5-worker.mjs:4',
			'php8.5.wasm:4'
		]);
	});

	it('orders the files, so the same fetch produces the same pin', () => {
		const root = fixture();
		mkdirSync(join(root, '.interp'), { recursive: true });
		for (const name of ['php8.5.wasm', 'php8.5-worker.mjs', 'php8.5.wasm.br']) {
			writeFileSync(join(root, '.interp', name), name);
		}
		const paths = result('8.5', {
			wasm: join(root, '.interp/php8.5.wasm'),
			glue: join(root, '.interp/php8.5-worker.mjs'),
			frame: join(root, '.interp/php8.5.wasm.br')
		});
		const once = buildPin(paths, 'control85', '8.5');
		const twice = buildPin(paths, 'control85', '8.5');
		expect(JSON.stringify(once)).toBe(JSON.stringify(twice));
		expect(once.files.map((f) => f.path)).toEqual([...once.files.map((f) => f.path)].sort());
	});
});

describe('fetching a version the seam does not import measures the incumbent', () => {
	it('passes when the fetched files are the ones the alias reaches', () => {
		expect(() => assertSeamImports(checkout(), result('8.5'))).not.toThrow();
	});

	it('refuses a fetch for a version the seam never imports', () => {
		expect(() => assertSeamImports(checkout(), result('8.3'))).toThrow(
			/would ship the interpreter already on disk/
		);
	});

	it('names both sides, because the tree still builds and the gate still passes', () => {
		let message = '';
		try {
			assertSeamImports(checkout(), result('8.3'));
		} catch (cause) {
			message = cause instanceof Error ? cause.message : String(cause);
		}
		expect(message).toContain('.interp/php8.5.wasm');
		expect(message).toContain('.interp/php8.3.wasm');
	});
});
