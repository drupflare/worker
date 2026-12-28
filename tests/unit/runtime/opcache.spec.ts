import { describe, expect, it } from 'vitest';
import {
	DEFAULT_OPCACHE_MODE,
	OPCACHE_MODES,
	type OpcacheFs,
	opcacheIni,
	opcacheMode,
	opcachePackResponse,
	opcachePackState,
	opcacheSourceKey,
	splitOpcachePack
} from '../../../src/runtime/opcache';

/** a directory tree over byte files, enough of the interpreter's FS for the pack walk */
function memfs(files: Record<string, Uint8Array>): OpcacheFs {
	const dirs = new Set<string>(['/tmp']);
	for (const p of Object.keys(files)) {
		for (
			let d = p.slice(0, p.lastIndexOf('/'));
			d.length > 0;
			d = d.slice(0, d.lastIndexOf('/'))
		)
			dirs.add(d);
	}
	return {
		readdir: (dir) => {
			const names = new Set<string>();
			for (const p of [...Object.keys(files), ...dirs]) {
				if (p.startsWith(`${dir}/`))
					names.add(p.slice(dir.length + 1).split('/')[0] as string);
			}
			return [...names];
		},
		stat: (p) => ({
			mode: dirs.has(p) ? 0o40000 : 0o100000,
			size: files[p]?.length ?? 0
		}),
		isDir: (mode) => (mode & 0o170000) === 0o40000,
		readFile: (p) => {
			const bytes = files[p];
			if (bytes === undefined) throw new Error(`ENOENT ${p}`);
			return bytes;
		}
	};
}

describe('opcacheMode', () => {
	it('accepts every named arm, trimmed', () => {
		for (const mode of OPCACHE_MODES) expect(opcacheMode(` ${mode} `)).toBe(mode);
	});

	it('falls back to the shipping arm on an unknown or missing value', () => {
		expect(DEFAULT_OPCACHE_MODE).toBe('off');
		expect(opcacheMode('turbo')).toBe('off');
		expect(opcacheMode(undefined)).toBe('off');
		expect(opcacheMode('')).toBe('off');
	});
});

describe('opcacheIni', () => {
	it('turns opcache off by default', () => {
		expect(opcacheIni()).toEqual(['opcache.enable=0', 'opcache.enable_cli=0']);
	});

	it('shm has no file cache lines', () => {
		const ini = opcacheIni('shm');
		expect(ini).toContain('opcache.enable=1');
		expect(ini.some((l) => l.startsWith('opcache.file_cache'))).toBe(false);
	});

	it('file is a file-only store and pack adds read-only on top of it', () => {
		const file = opcacheIni('file');
		expect(file).toContain('opcache.file_cache_only=1');
		expect(file).not.toContain('opcache.file_cache_read_only=1');
		expect(opcacheIni('pack')).toEqual([...file, 'opcache.file_cache_read_only=1']);
	});
});

describe('opcacheSourceKey', () => {
	it('is stable under lock key order and moves with a version', () => {
		const a = opcacheSourceKey('d1', { 'a/x': '1.0.0', 'b/y': '2.0.0' });
		expect(opcacheSourceKey('d1', { 'b/y': '2.0.0', 'a/x': '1.0.0' })).toBe(a);
		expect(opcacheSourceKey('d1', { 'a/x': '1.0.1', 'b/y': '2.0.0' })).not.toBe(a);
		expect(opcacheSourceKey('d2', { 'a/x': '1.0.0', 'b/y': '2.0.0' })).not.toBe(a);
		expect(a).toMatch(/^d1:[0-9a-f]{8}$/);
	});
});

describe('opcachePackResponse', () => {
	const bytes = (...values: number[]) => new Uint8Array(values);

	it('carries the manifest and every file in one body, without settings.php', async () => {
		const fs = memfs({
			'/tmp/a/drupal/core/x.php.bin': bytes(1, 2, 3),
			'/tmp/a/drupal/sites/default/settings.php.bin': bytes(9),
			'/tmp/a/drupal/core/y.php.bin': bytes(4, 5)
		});
		const body = new Uint8Array(await opcachePackResponse(fs, 'file').arrayBuffer());
		const pack = splitOpcachePack(body);
		expect(pack.mode).toBe('file');
		expect([...pack.files.keys()]).toEqual([
			'/tmp/a/drupal/core/x.php.bin',
			'/tmp/a/drupal/core/y.php.bin'
		]);
		expect([...(pack.files.get('/tmp/a/drupal/core/x.php.bin') ?? [])]).toEqual([1, 2, 3]);
		expect([...(pack.files.get('/tmp/a/drupal/core/y.php.bin') ?? [])]).toEqual([4, 5]);
	});

	it('fails the body when a listed file cannot be read, rather than truncating it', async () => {
		const fs = memfs({ '/tmp/a/drupal/core/x.php.bin': bytes(1) });
		const gone = {
			...fs,
			readFile: () => {
				throw new Error('ENOENT');
			}
		};
		await expect(opcachePackResponse(gone, 'file').arrayBuffer()).rejects.toThrow();
	});

	it('refuses a body cut short', async () => {
		const fs = memfs({ '/tmp/a/drupal/core/x.php.bin': bytes(1, 2, 3) });
		const body = new Uint8Array(await opcachePackResponse(fs, 'file').arrayBuffer());
		expect(() => splitOpcachePack(body.subarray(0, body.length - 1))).toThrow();
	});
});

describe('opcachePackState', () => {
	const key = opcacheSourceKey('d1', { 'a/x': '1.0.0' });

	it('is none without a pack, outside the pack arm, or without the lazy mount', () => {
		expect(opcachePackState(undefined, 'pack', true, key)).toBe('none');
		expect(opcachePackState({ source: key }, 'file', true, key)).toBe('none');
		expect(opcachePackState({ source: key }, 'pack', false, key)).toBe('none');
	});

	it('is usable when the sources agree and stale when they do not', () => {
		expect(opcachePackState({ source: key }, 'pack', true, key)).toBe('usable');
		expect(opcachePackState({ source: 'other' }, 'pack', true, key)).toBe('stale');
	});
});
