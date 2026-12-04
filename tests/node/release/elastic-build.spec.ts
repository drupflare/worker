import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	compareExports,
	ELASTIC_LOCK,
	ELASTIC_OUT,
	ELASTIC_SOURCE,
	emitElasticCall,
	lockMismatch,
	REQUIRED_EXPORTS,
	type ElasticLockFile
} from '../../../scripts/build/elastic-call.ts';

const root = resolve(process.cwd());

/** a module exporting one empty function per name */
function moduleExporting(names: string[]): Uint8Array {
	const leb = (n: number) => [n];
	const str = (s: string) => [s.length, ...Buffer.from(s)];
	const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
	const types = section(1, [1, 0x60, 0, 0]);
	const funcs = section(3, [names.length, ...names.map(() => 0)]);
	const exports = section(7, [names.length, ...names.flatMap((n, i) => [...str(n), 0, i])]);
	const code = section(10, [names.length, ...names.flatMap(() => [2, 0, 0x0b])]);
	return new Uint8Array([
		0,
		0x61,
		0x73,
		0x6d,
		1,
		0,
		0,
		0,
		...types,
		...funcs,
		...exports,
		...code
	]);
}

const lock = JSON.parse(readFileSync(join(root, ELASTIC_LOCK), 'utf8')) as ElasticLockFile;

describe('compareExports', () => {
	it('reports an export the pass dropped', () => {
		const out = compareExports(moduleExporting(['a', 'b', 'c']), moduleExporting(['a', 'c']));
		expect(out.missing).toEqual(['b']);
		expect(out.added).toEqual([]);
		expect(out.source).toBe(3);
		expect(out.output).toBe(2);
	});

	it('reports a required export missing from either side', () => {
		const out = compareExports(moduleExporting(['a']), moduleExporting(['a']));
		expect(out.required).toEqual([...REQUIRED_EXPORTS]);
	});

	it('accepts a pass that keeps every export', () => {
		const names = [...REQUIRED_EXPORTS, 'x'];
		const out = compareExports(moduleExporting(names), moduleExporting([...names, 'extra']));
		expect(out.missing).toEqual([]);
		expect(out.required).toEqual([]);
		expect(out.added).toEqual(['extra']);
	});
});

describe('wrangler.paged.jsonc', () => {
	const read = (f: string) =>
		JSON.parse(readFileSync(join(root, f), 'utf8')) as Record<string, any>;

	it('is wrangler.jsonc with one more alias and nothing else', () => {
		const { alias: pagedAlias, ...pagedRest } = read('wrangler.paged.jsonc');
		const { alias: baseAlias, ...baseRest } = read('wrangler.jsonc');
		expect(pagedRest).toEqual(baseRest);
		expect(pagedAlias).toEqual({
			...baseAlias,
			'./runtime/elastic-binary.js': './src/runtime/elastic-binary-call.ts'
		});
	});

	it('is the only config that aliases the call arm', () => {
		expect(read('wrangler.jsonc').alias['./runtime/elastic-binary.js']).toBeUndefined();
	});
});

describe('lockMismatch', () => {
	it('is silent when a build reproduces the lock', () => {
		expect(lockMismatch(lock, lock)).toBeUndefined();
	});

	it('names the first field that differs', () => {
		const other = structuredClone(lock);
		other.module.sha256 = '0'.repeat(64);
		expect(lockMismatch(other, lock)).toContain('module');
		const pass = structuredClone(lock);
		pass.pass.sha256 = '1'.repeat(64);
		expect(lockMismatch(pass, lock)).toContain('pass');
	});
});

describe('emitElasticCall without a folio checkout', () => {
	it('skips and writes nothing, so the paged bundle fails loudly instead of loading a stub', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'elastic-skip-'));
		const out = await emitElasticCall(dir, { env: { FOLIO_SRC: join(dir, 'nowhere') } });
		expect(out.state).toBe('skipped');
		expect(existsSync(join(dir, ELASTIC_OUT.wasm))).toBe(false);
		expect(existsSync(join(dir, '.interp'))).toBe(false);
	});
});

const built = existsSync(join(root, ELASTIC_OUT.wasm));

describe.skipIf(!built)('the built call arm', () => {
	const wasm = () => new Uint8Array(readFileSync(join(root, ELASTIC_OUT.wasm)));

	it('is the module the lock names', async () => {
		const { createHash } = await import('node:crypto');
		const bytes = wasm();
		expect(bytes.length).toBe(lock.module.bytes);
		expect(createHash('sha256').update(bytes).digest('hex')).toBe(lock.module.sha256);
	});

	it('keeps every export of the tuned binary it was made from', () => {
		const compared = compareExports(
			new Uint8Array(readFileSync(join(root, ELASTIC_SOURCE))),
			wasm()
		);
		expect(compared.missing).toEqual([]);
		expect(compared.required).toEqual([]);
		expect(compared.output).toBe(lock.exports);
	});

	it('writes a layout whose digests are the lock and the source it read', () => {
		const layout = JSON.parse(readFileSync(join(root, ELASTIC_OUT.layout), 'utf8'));
		expect(layout.moduleSha256).toBe(lock.module.sha256);
		expect(layout.sourceSha256).toBe(lock.source.sha256);
		expect(layout.identity.at(-1)[1]).toBe(layout.heapStart);
	});
});
