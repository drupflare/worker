import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
	assetRequestCounts,
	lazyMountBytes,
	PACK_INDEX_BYTES,
	packCachedEnv
} from '../../../src/do/lazy-mount';
import {
	coldPackCacheChunks,
	ColdPackCorrupt,
	coldPackEnabled,
	coldPackEnv,
	liveBlobBytes,
	type ColdPackEnv
} from '../../../src/ops/cold/pack';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * COLD_PACK: the Drupal pack is staged into the object's storage once and read from there.
 *
 * The staging pin is injected (`options.pin`), so the specs run on a three-chunk pack instead of the
 * shipped 13 MB one; the pin the shipped file carries is checked by `gen/core-pack.ts --check`.
 */

const CHUNK = 65_536;

function packBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	let x = 12345;
	for (let i = 0; i < length; i++) {
		x = (x * 1103515245 + 12345) & 0x7fffffff;
		bytes[i] = x >> 16;
	}
	return bytes;
}

const pinOf = (bytes: Uint8Array) => ({
	digest: createHash('sha256').update(bytes).digest('hex'),
	length: bytes.length
});

function fakeAssets(bytes: Uint8Array, status = 200) {
	const calls = { fetched: 0 };
	const assets = {
		fetch: async () => {
			calls.fetched += 1;
			return new Response(status === 200 ? bytes.slice() : null, { status });
		}
	} as unknown as Fetcher;
	return { assets, calls };
}

function siteOf(obj: ServeDo, env: ColdPackEnv) {
	return { sql: obj.sql as unknown as SqlStorage, env };
}

const rowCount = (obj: ServeDo, table: string) =>
	Number(
		(obj.sql as unknown as SqlStorage).exec(`SELECT COUNT(*) AS n FROM ${table}`).one()['n']
	);

describe('coldPackEnv', () => {
	it('serves a source when the flag is unset', async () => {
		const bytes = packBytes(CHUNK + 7);
		const out = await inObject(freshSite(), async (obj) => {
			const env: ColdPackEnv = { ASSETS: fakeAssets(bytes).assets };
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			return { wrapped: wrapped !== env, length: source?.length };
		});
		expect(out).toEqual({ wrapped: true, length: bytes.length });
	});

	it('returns the env it was given only when the flag is 0', async () => {
		const out = await inObject(freshSite(), (obj) => {
			const env: ColdPackEnv = { ASSETS: fakeAssets(packBytes(10)).assets, COLD_PACK: '0' };
			return coldPackEnv(siteOf(obj, env), env) === env;
		});
		expect(out).toBe(true);
	});

	it('drops the chunks of an earlier pack once a new one is staged', async () => {
		const first = packBytes(CHUNK * 2);
		const second = packBytes(CHUNK * 3 + 9);
		const out = await inObject(freshSite(), async (obj) => {
			const stage = async (bytes: Uint8Array) => {
				const env: ColdPackEnv = { ASSETS: fakeAssets(bytes).assets };
				const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
				await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			};
			await stage(first);
			const afterFirst = rowCount(obj, 'cfw_pack_chunk');
			await stage(second);
			const sql = obj.sql as unknown as SqlStorage;
			const digests = sql
				.exec('SELECT DISTINCT digest FROM cfw_pack_chunk')
				.toArray()
				.map((row) => row['digest']);
			return {
				afterFirst,
				chunks: rowCount(obj, 'cfw_pack_chunk'),
				roots: rowCount(obj, 'cfw_pack_root'),
				digests
			};
		});
		expect(out).toEqual({
			afterFirst: 2,
			chunks: 4,
			roots: 1,
			digests: [pinOf(second).digest]
		});
	});

	it('does not write a row when a second boot finds the pack staged', async () => {
		const bytes = packBytes(CHUNK * 2);
		const out = await inObject(freshSite(), async (obj) => {
			const env: ColdPackEnv = { ASSETS: fakeAssets(bytes).assets };
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const sql = obj.sql as unknown as SqlStorage;
			const spy = vi.spyOn(sql, 'exec');
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const writes = spy.mock.calls.filter(([text]) =>
				/^\s*(INSERT|UPDATE|DELETE)/i.test(String(text))
			).length;
			spy.mockRestore();
			return writes;
		});
		expect(out).toBe(0);
	});

	it('stages the WordPress pack from its own prefix and keeps the Drupal pack beside it', async () => {
		const drupal = packBytes(CHUNK + 3);
		const wordpress = packBytes(CHUNK * 2 + 9).map((b) => b ^ 0x5a);
		const out = await inObject(freshSite(), async (obj) => {
			const urls: string[] = [];
			const assets = {
				fetch: async (request: Request) => {
					urls.push(new URL(request.url).pathname);
					return new Response(
						(request.url.includes('wordpress') ? wordpress : drupal).slice()
					);
				}
			} as unknown as Fetcher;
			const env: ColdPackEnv = { ASSETS: assets };
			const wrapped = coldPackEnv(siteOf(obj, env), env, {
				pins: { 'drupal-pf': pinOf(drupal), 'wordpress/pf': pinOf(wordpress) }
			});
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const source = await wrapped.SQL_PACK_SOURCE?.('wordpress/pf');
			return {
				urls,
				length: source?.length,
				head: Array.from(source?.subarray(0, 4) ?? []),
				roots: rowCount(obj, 'cfw_pack_root')
			};
		});
		expect(out.urls).toEqual(['/drupal-pf/core.pf.bin', '/wordpress/pf/core.pf.bin']);
		expect(out.length).toBe(wordpress.length);
		expect(out.head).toEqual(Array.from(wordpress.subarray(0, 4)));
		expect(out.roots).toBe(2);
	});

	it.each([
		['Drupal on free', { CMS: 'drupal', PLAN: 'free' }, true],
		['Drupal with no CMS or plan named', {}, true],
		['Drupal on paid', { CMS: 'drupal', PLAN: 'paid' }, true],
		['WordPress on free', { CMS: 'wordpress', PLAN: 'free' }, false],
		['WordPress with no plan named', { CMS: 'wordpress' }, false],
		['WordPress on paid', { CMS: 'wordpress', PLAN: 'paid' }, true],
		['WordPress on free with COLD_PACK=1', { CMS: 'wordpress', COLD_PACK: '1' }, true],
		['Drupal on paid with COLD_PACK=0', { CMS: 'drupal', PLAN: 'paid', COLD_PACK: '0' }, false]
	])('stages the pack by default for %s: %s', (_name, vars, expected) => {
		expect(coldPackEnabled(vars)).toBe(expected);
	});

	it('hands WordPress on free its own env back and WordPress on paid a source', async () => {
		const bytes = packBytes(CHUNK);
		const out = await inObject(freshSite(), async (obj) => {
			const free = { ASSETS: fakeAssets(bytes).assets, CMS: 'wordpress' } as ColdPackEnv;
			const paid = { ...free, PLAN: 'paid' } as ColdPackEnv;
			return [
				coldPackEnv(siteOf(obj, free), free) === free,
				coldPackEnv(siteOf(obj, paid), paid) !== paid
			];
		});
		expect(out).toEqual([true, true]);
	});

	it('defaults the file budget to 4 MiB and lets an explicit value win', async () => {
		const bytes = packBytes(CHUNK);
		const out = await inObject(freshSite(), async (obj) => {
			const unset: ColdPackEnv = { ASSETS: fakeAssets(bytes).assets };
			const set: ColdPackEnv = { ...unset, LAZY_FS_BUDGET_BYTES: '8388608' };
			return [
				coldPackEnv(siteOf(obj, unset), unset, { pin: pinOf(bytes) }).LAZY_FS_BUDGET_BYTES,
				coldPackEnv(siteOf(obj, set), set, { pin: pinOf(bytes) }).LAZY_FS_BUDGET_BYTES
			];
		});
		expect(out).toEqual(['4194304', '8388608']);
	});

	it('stages through the original binding, so the pack cache never keeps the fetched pack', async () => {
		const bytes = packBytes(CHUNK * 2 + 5);
		const out = await inObject(freshSite(), async (obj) => {
			const { assets, calls } = fakeAssets(bytes);
			const raw: ColdPackEnv = { ASSETS: assets };
			const cached = packCachedEnv(raw);
			const wrapped = coldPackEnv(siteOf(obj, raw), cached, { pin: pinOf(bytes) });
			const before = assetRequestCounts();
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const staged = assetRequestCounts();
			// the control: a pack request through the cache is one the counters see
			await cached.ASSETS.fetch('https://assets.local/drupal-pf/core.pf.bin');
			const control = assetRequestCounts();
			return {
				fetched: calls.fetched,
				stagedPack: staged.packFetched - before.packFetched,
				stagedOther: staged.other - before.other,
				controlPack: control.packFetched - staged.packFetched
			};
		});
		expect(out).toEqual({ fetched: 2, stagedPack: 0, stagedOther: 0, controlPack: 1 });
	});

	it('serves the pack it staged, across chunk boundaries and the short last chunk', async () => {
		const bytes = packBytes(CHUNK * 2 + 1_234);
		const out = await inObject(freshSite(), async (obj) => {
			const { assets, calls } = fakeAssets(bytes);
			const env: ColdPackEnv = { ASSETS: assets, COLD_PACK: '1' };
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const other = await wrapped.SQL_PACK_SOURCE?.('drupal-opc');
			if (!source) return undefined;
			const whole = source.subarray(0, source.length);
			const across = source.subarray(CHUNK - 10, CHUNK + 10);
			const tail = source.subarray(bytes.length - 5, bytes.length);
			// a second mount finds the staged rows and fetches nothing
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			return {
				length: source.length,
				other,
				whole: Buffer.compare(whole, bytes) === 0,
				across: Buffer.compare(across, bytes.subarray(CHUNK - 10, CHUNK + 10)) === 0,
				tail: Buffer.compare(tail, bytes.subarray(bytes.length - 5)) === 0,
				chunks: rowCount(obj, 'cfw_pack_chunk'),
				roots: rowCount(obj, 'cfw_pack_root'),
				fetched: calls.fetched
			};
		});
		expect(out).toEqual({
			length: bytes.length,
			other: undefined,
			whole: true,
			across: true,
			tail: true,
			chunks: 3,
			roots: 1,
			fetched: 1
		});
	});

	it('keeps at most COLD_PACK_CACHE_CHUNKS chunks in memory', async () => {
		const bytes = packBytes(CHUNK * 3);
		const resident = await inObject(freshSite(), async (obj) => {
			const env: ColdPackEnv = {
				ASSETS: fakeAssets(bytes).assets,
				COLD_PACK: '1',
				COLD_PACK_CACHE_CHUNKS: '2'
			};
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			source?.subarray(0, source.length);
			return source?.residentBytes;
		});
		expect(resident).toBe(CHUNK * 2);
	});

	it('reports the blob bytes a storage-backed layer holds now, beside the ones the mount counted', async () => {
		const bytes = packBytes(CHUNK * 3);
		const out = await inObject(freshSite(), async (obj) => {
			const env: ColdPackEnv = {
				ASSETS: fakeAssets(bytes).assets,
				COLD_PACK: '1',
				COLD_PACK_CACHE_CHUNKS: '2'
			};
			const site = siteOf(obj, env);
			expect(liveBlobBytes(site, 777)).toBeUndefined();
			const wrapped = coldPackEnv(site, env, { pin: pinOf(bytes) });
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const live = liveBlobBytes(site, 777);
			const before = live?.();
			source?.subarray(0, source.length);
			const after = live?.();
			coldPackEnv(site, env, { pin: pinOf(bytes) });
			return { before, after, rebooted: liveBlobBytes(site, 777) };
		});
		expect(out).toEqual({ before: 777, after: 777 + CHUNK * 2, rebooted: undefined });
	});

	it('reads through the instance that owns the interpreter now, not the one that staged the pack', async () => {
		const bytes = packBytes(CHUNK * 3);
		const out = await inObject(freshSite(), async (obj) => {
			const real = obj.sql as unknown as SqlStorage;
			const log = (name: string, calls: string[]) =>
				({
					exec: (...args: Parameters<SqlStorage['exec']>) => {
						calls.push(name);
						return real.exec(...args);
					}
				}) as unknown as SqlStorage;
			const first: string[] = [];
			const second: string[] = [];
			const owner = { current: { sql: log('first', first) } };
			const env: ColdPackEnv = {
				ASSETS: fakeAssets(bytes).assets,
				COLD_PACK: '1',
				COLD_PACK_CACHE_CHUNKS: '1'
			};
			const site = { sql: owner.current.sql, env, phpOwner: owner };
			const source = await coldPackEnv(site, env, { pin: pinOf(bytes) }).SQL_PACK_SOURCE?.(
				'drupal-pf'
			);
			// a later instance adopts the interpreter; the old instance's handle would now refuse I/O
			first.length = 0;
			owner.current = { sql: log('second', second) };
			const whole = source?.subarray(0, source.length);
			return {
				same: whole ? Buffer.compare(whole, bytes) === 0 : false,
				first: first.length,
				second: second.length > 0
			};
		});
		expect(out).toEqual({ same: true, first: 0, second: true });
	});

	it('refuses an asset that differs from the pin, stages nothing, and answers undefined', async () => {
		const good = packBytes(CHUNK + 500);
		const bad = packBytes(CHUNK + 500);
		bad[CHUNK + 3]! ^= 0xff;
		const out = await inObject(freshSite(), async (obj) => {
			const lines: string[] = [];
			const env: ColdPackEnv = { ASSETS: fakeAssets(bad).assets, COLD_PACK: '1' };
			const wrapped = coldPackEnv(siteOf(obj, env), env, {
				pin: pinOf(good),
				log: (line) => lines.push(line)
			});
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			return {
				source,
				chunks: rowCount(obj, 'cfw_pack_chunk'),
				roots: rowCount(obj, 'cfw_pack_root'),
				logged: lines.length
			};
		});
		expect(out).toEqual({ source: undefined, chunks: 0, roots: 0, logged: 1 });
	});

	it('answers undefined when the asset is missing, so the mount reads ASSETS as before', async () => {
		const out = await inObject(freshSite(), async (obj) => {
			const lines: string[] = [];
			const env: ColdPackEnv = {
				ASSETS: fakeAssets(packBytes(10), 404).assets,
				COLD_PACK: '1'
			};
			const wrapped = coldPackEnv(siteOf(obj, env), env, {
				pin: pinOf(packBytes(10)),
				log: (line) => lines.push(line)
			});
			return { source: await wrapped.SQL_PACK_SOURCE?.('drupal-pf'), logged: lines.length };
		});
		expect(out).toEqual({ source: undefined, logged: 1 });
	});

	it('refuses a stored chunk that no longer matches its hash, and stages again on the next mount', async () => {
		const bytes = packBytes(CHUNK * 2);
		const out = await inObject(freshSite(), async (obj) => {
			const { assets, calls } = fakeAssets(bytes);
			const env: ColdPackEnv = { ASSETS: assets, COLD_PACK: '1' };
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const sql = obj.sql as unknown as SqlStorage;
			sql.exec('UPDATE cfw_pack_chunk SET bytes = ? WHERE part = 1', new Uint8Array(CHUNK));
			const damaged = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			let caught: unknown;
			try {
				damaged?.subarray(CHUNK, CHUNK + 10);
			} catch (error) {
				caught = error;
			}
			const rootsAfter = rowCount(obj, 'cfw_pack_root');
			const healed = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			return {
				corrupt: caught instanceof ColdPackCorrupt,
				part: caught instanceof ColdPackCorrupt ? caught.part : -1,
				rootsAfter,
				healed: healed
					? Buffer.compare(healed.subarray(0, healed.length), bytes) === 0
					: false,
				fetched: calls.fetched
			};
		});
		expect(out).toEqual({ corrupt: true, part: 1, rootsAfter: 0, healed: true, fetched: 2 });
	});

	it('rejects a range outside the pack', async () => {
		const bytes = packBytes(100);
		const out = await inObject(freshSite(), async (obj) => {
			const env: ColdPackEnv = { ASSETS: fakeAssets(bytes).assets, COLD_PACK: '1' };
			const wrapped = coldPackEnv(siteOf(obj, env), env, { pin: pinOf(bytes) });
			const source = await wrapped.SQL_PACK_SOURCE?.('drupal-pf');
			const attempt = (start: number, end: number) => {
				try {
					source?.subarray(start, end);
					return 'ok';
				} catch (error) {
					return error instanceof RangeError ? 'RangeError' : 'other';
				}
			};
			return [attempt(-1, 5), attempt(5, 4), attempt(0, 101), attempt(0.5, 4)];
		});
		expect(out).toEqual(['RangeError', 'RangeError', 'RangeError', 'RangeError']);
	});
});

describe('lazyMountBytes', () => {
	const lazy = (blobBytes: number, extra: object = {}) =>
		({ mode: 'lazy', blobBytes, inflateStats: { residentBytes: 100 }, ...extra }) as never;

	it('counts the pack index for any lazy mount, even one whose blob reads zero', () => {
		expect(lazyMountBytes(lazy(0)).index).toBe(PACK_INDEX_BYTES);
		expect(lazyMountBytes(lazy(13_012_361)).index).toBe(PACK_INDEX_BYTES);
	});

	it('counts nothing for a streaming mount or no mount', () => {
		expect(lazyMountBytes({ mode: 'streaming' } as never).index).toBe(0);
		expect(lazyMountBytes(undefined)).toMatchObject({ blob: 0, index: 0, resident: 0 });
	});

	it('reads the live blob bytes when the mount has them, and the mount-time figure otherwise', () => {
		let held = 500;
		expect(lazyMountBytes(lazy(0, { liveBlobBytes: () => held })).blob).toBe(500);
		held = 900;
		expect(lazyMountBytes(lazy(0, { liveBlobBytes: () => held })).blob).toBe(900);
		expect(lazyMountBytes(lazy(1234)).blob).toBe(1234);
	});
});

describe('coldPackCacheChunks', () => {
	it('defaults to 8, caps at 64 and ignores a value that is not a positive integer', () => {
		expect(coldPackCacheChunks(undefined)).toBe(8);
		expect(coldPackCacheChunks('3')).toBe(3);
		expect(coldPackCacheChunks('1000')).toBe(64);
		expect(coldPackCacheChunks('0')).toBe(8);
		expect(coldPackCacheChunks('many')).toBe(8);
	});
});
