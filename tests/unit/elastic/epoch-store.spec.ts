import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EpochCheckpointAdapter } from '../../../src/elastic/epoch-checkpoint';
import { type EpochRoot, EpochRootStore, epochRootKey } from '../../../src/elastic/epoch-root';
import { EpochPageStore } from '../../../src/elastic/epoch-store';
import type { PagedStreamRoot } from '../../../src/elastic/epoch-types';
import { SpillBudgetSpent } from '../../../src/elastic/packed-store';
import { deflatePageCodec } from '../../../src/elastic/page-codec';
import type { SqlLike } from '../../../src/elastic/tiered-store';

const PAGE = 65536;

/** runs `fn` with the real ctx.storage.sql of a real Durable Object */
async function withSql<T>(fn: (sql: SqlLike) => T): Promise<T> {
	const stub = env.SITE.get(env.SITE.newUniqueId());
	return runInDurableObject(stub, (instance) => {
		const ctx = (instance as unknown as { ctx: { storage: { sql: SqlLike } } }).ctx;
		return fn(ctx.storage.sql);
	});
}

const filled = (fill: number) => new Uint8Array(PAGE).fill(fill);
const zero = () => new Uint8Array(PAGE);

/** a sealed store held in memory, with the same three calls the Durable Object one has */
function memorySealed() {
	const map = new Map<string, string>();
	return {
		map,
		get: (key: string) => map.get(key),
		put: (key: string, value: string) => void map.set(key, value),
		delete: (key: string) => void map.delete(key)
	};
}

const root = (epoch: number, cursor = 'cursor-1'): EpochRoot => ({
	epoch,
	logicalBytes: PAGE * 2,
	hashes: Buffer.alloc(32, epoch).toString('base64'),
	globals: [
		['sp', 'number', '65536'],
		['heap', 'bigint', '9007199254740993']
	],
	cursor,
	identity: { php: 'abc' }
});

describe('EpochPageStore', () => {
	it('reads a flushed page back at its epoch and reports a never-written page as absent', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			store.write(3, filled(5));
			store.flush();
			const out = new Uint8Array(PAGE);
			expect(store.readAt(1, 3, out)).toBe(true);
			expect(out).toEqual(filled(5));

			const untouched = filled(7);
			expect(store.readAt(1, 4, untouched)).toBe(false);
			expect(untouched).toEqual(filled(7));
			expect(() => store.read(4, new Uint8Array(PAGE))).toThrow(
				'folio.pager: no stored page 4'
			);
		}));

	it('keeps the epoch 1 bytes of a page rewritten in epoch 2', () =>
		withSql((sql) => {
			const first = new EpochPageStore(sql, 'op', { poolBytes: 0, committedEpoch: 0 });
			first.write(0, filled(1));
			first.flush();
			const second = new EpochPageStore(sql, 'op', { poolBytes: 0, committedEpoch: 1 });
			second.write(0, filled(2));
			second.flush();

			const out = new Uint8Array(PAGE);
			expect(second.readAt(1, 0, out)).toBe(true);
			expect(out).toEqual(filled(1));
			expect(second.readAt(2, 0, out)).toBe(true);
			expect(out).toEqual(filled(2));
		}));

	it('reads a page from an older epoch row when the newer row does not hold it', () =>
		withSql((sql) => {
			const first = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			first.write(0, filled(1));
			first.write(1, filled(2));
			first.flush();
			const second = new EpochPageStore(sql, 'op', {
				poolBytes: PAGE * 4,
				committedEpoch: 1
			});
			second.write(2, filled(3));
			second.flush();

			const out = new Uint8Array(PAGE);
			expect(second.readAt(2, 0, out)).toBe(true);
			expect(out).toEqual(filled(1));
			expect(second.readAt(2, 1, out)).toBe(true);
			expect(out).toEqual(filled(2));

			const mask = sql
				.exec('SELECT mask FROM cfw_pg_epoch WHERE op = ? AND grp = 0 AND epoch = 2', 'op')
				.toArray()[0];
			expect(Number(mask!['mask'])).toBe(1 << 2);
		}));

	it('merges two flushes of one group in one epoch', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			store.write(0, filled(1));
			store.flush();
			store.write(1, filled(2));
			store.flush();

			const rows = sql.exec('SELECT COUNT(*) AS n FROM cfw_pg_epoch').toArray()[0];
			expect(Number(rows!['n'])).toBe(1);
			const out = new Uint8Array(PAGE);
			expect(store.readAt(1, 0, out)).toBe(true);
			expect(out).toEqual(filled(1));
			expect(store.readAt(1, 1, out)).toBe(true);
			expect(out).toEqual(filled(2));
		}));

	it('stores a written zero page as NULL with its bit set, and reads it as zeros', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			store.write(2, zero());
			store.flush();

			const row = sql
				.exec('SELECT mask, p2 FROM cfw_pg_epoch WHERE op = ? AND grp = 0', 'op')
				.toArray()[0];
			expect(Number(row!['mask'])).toBe(1 << 2);
			expect(row!['p2']).toBeNull();
			const out = filled(9);
			expect(store.readAt(1, 2, out)).toBe(true);
			expect(out).toEqual(zero());
		}));

	it('reports each codec decode with the running count', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'decode-hook', {
				poolBytes: 0,
				committedEpoch: 0,
				codec: deflatePageCodec()
			});
			const seen: number[] = [];
			store.onDecode = (n) => seen.push(n);
			store.write(0, filled(7));
			store.flush();
			const out = new Uint8Array(PAGE);
			store.read(0, out);
			store.read(0, out);
			expect(out).toEqual(filled(7));
			expect(seen).toEqual([1, 2]);
		}));

	it('counts a page flushed again in the same epoch once, at its latest stored size', () =>
		withSql((sql) => {
			const codec = deflatePageCodec();
			const text = Uint8Array.from({ length: PAGE }, (_, i) => (i % 97 === 0 ? i : 65) & 255);
			let x = 2463534242;
			const noise = Uint8Array.from(
				{ length: PAGE },
				() => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x) & 255
			);
			const store = new EpochPageStore(sql, 'rewrite', {
				poolBytes: 0,
				committedEpoch: 0,
				codec
			});
			store.write(0, noise);
			store.flush();
			const first = store.bytesStored;
			expect(first).toBeGreaterThan(PAGE / 2);
			store.write(0, text);
			store.flush();
			expect(store.pagesWritten).toBe(2);
			expect(store.bytesRaw).toBe(PAGE);
			expect(store.bytesStored).toBeLessThan(first);
			expect(store.bytesStored).toBeLessThan(4_000);
			store.write(0, noise);
			store.flush();
			expect(store.bytesStored).toBe(first);
		}));

	it('round-trips deflated pages through a real row, counts stored bytes, and reads raw rows back', () =>
		withSql((sql) => {
			const codec = deflatePageCodec();
			const text = Uint8Array.from({ length: PAGE }, (_, i) => (i % 97 === 0 ? i : 65) & 255);
			let x = 2463534242;
			const noise = Uint8Array.from(
				{ length: PAGE },
				() => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x) & 255
			);
			const writer = new EpochPageStore(sql, 'op', {
				poolBytes: 0,
				committedEpoch: 0,
				codec
			});
			writer.write(0, text);
			writer.write(1, noise);
			writer.write(2, zero());
			writer.flush();
			expect(writer.bytesRaw).toBe(3 * PAGE);
			expect(writer.bytesStored).toBeGreaterThan(PAGE);
			expect(writer.bytesStored).toBeLessThan(PAGE + 4_000);

			const reader = new EpochPageStore(sql, 'op', {
				poolBytes: 0,
				committedEpoch: 1,
				codec
			});
			for (const [page, want] of [
				[0, text],
				[1, noise],
				[2, zero()]
			] as const) {
				const out = filled(9);
				expect(reader.readAt(1, page, out)).toBe(true);
				expect(out).toEqual(want);
			}

			const plain = new EpochPageStore(sql, 'op2', { poolBytes: 0, committedEpoch: 0 });
			plain.write(0, text);
			plain.flush();
			const mixed = new EpochPageStore(sql, 'op2', {
				poolBytes: 0,
				committedEpoch: 1,
				codec
			});
			const out = new Uint8Array(PAGE);
			expect(mixed.readAt(1, 0, out)).toBe(true);
			expect(out).toEqual(text);
		}));

	it('deletes epoch 2 rows left by an earlier store on first use at committed epoch 1', () =>
		withSql((sql) => {
			const first = new EpochPageStore(sql, 'op', { poolBytes: 0, committedEpoch: 0 });
			first.write(0, filled(1));
			first.flush();
			const second = new EpochPageStore(sql, 'op', { poolBytes: 0, committedEpoch: 1 });
			second.write(0, filled(2));
			second.flush();
			expect(second.pendingEpoch).toBe(2);

			const third = new EpochPageStore(sql, 'op', { poolBytes: 0, committedEpoch: 1 });
			const count = () =>
				Number(
					sql
						.exec(
							'SELECT COUNT(*) AS n FROM cfw_pg_epoch WHERE op = ? AND epoch = 2',
							'op'
						)
						.toArray()[0]!['n']
				);
			// the delete left the constructor, so a boot that follows a lost attempt does not wait on it
			expect(count()).toBe(1);
			third.read(0, new Uint8Array(PAGE));
			expect(count()).toBe(0);
		}));

	it('keeps the pool within its budget and drops clean pages before it writes a dirty group', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 2, committedEpoch: 0 });
			store.write(0, filled(1));
			store.write(1, filled(2));
			store.flush();
			expect(store.rowsWritten).toBe(1);

			store.write(2, filled(3));
			expect(store.rowsWritten).toBe(1);
			expect(store.storedBytes).toBe(PAGE * 2);

			store.write(16, filled(4));
			expect(store.rowsWritten).toBe(1);
			expect(store.storedBytes).toBe(PAGE * 2);

			store.write(17, filled(5));
			expect(store.rowsWritten).toBe(2);
			expect(store.pagesWritten).toBe(3);
			expect(store.storedBytes).toBe(PAGE * 2);
			expect(store.peakBytes).toBeLessThanOrEqual(PAGE * 3);
		}));

	it('holds the most bytes the pool reached in peakBytes', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 2, committedEpoch: 0 });
			let observed = 0;
			for (let page = 0; page < 40; page++) {
				store.write(page, filled(page + 1));
				expect(store.storedBytes).toBeLessThanOrEqual(PAGE * 3);
				observed = Math.max(observed, store.storedBytes);
			}
			expect(store.peakBytes).toBeGreaterThanOrEqual(observed);
			expect(store.peakBytes).toBeLessThanOrEqual(PAGE * 3);
		}));

	it('throws SpillBudgetSpent and writes no row past the row budget', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', {
				poolBytes: 0,
				committedEpoch: 0,
				rowBudget: 2
			});
			store.write(0, filled(1));
			store.write(8, filled(2));
			expect(() => store.write(16, filled(3))).toThrow(SpillBudgetSpent);
			expect(store.rowsWritten).toBe(2);
			const rows = sql.exec('SELECT COUNT(*) AS n FROM cfw_pg_epoch').toArray()[0];
			expect(Number(rows!['n'])).toBe(2);
		}));

	it('reports the cumulative pages written after each row', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			const seen: number[] = [];
			store.onPagesWritten = (total) => seen.push(total);
			store.write(0, filled(1));
			store.write(1, filled(2));
			store.write(8, filled(3));
			store.flush();
			expect(seen).toEqual([2, 3]);
		}));

	it('writes nothing on discard', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			store.write(0, filled(1));
			store.discard();
			store.flush();
			expect(store.storedBytes).toBe(0);
			expect(store.rowsWritten).toBe(0);
			const rows = sql.exec('SELECT COUNT(*) AS n FROM cfw_pg_epoch').toArray()[0];
			expect(Number(rows!['n'])).toBe(0);
		}));
});

describe('EpochRootStore', () => {
	it('round-trips the epoch, hashes and globals of a staged root', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			roots.stage(root(1));
			expect(roots.read()).toEqual(root(1));
		}));

	it('refuses a root whose payload was changed after staging', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			roots.stage(root(1));
			sql.exec(
				"UPDATE cfw_pg_root SET payload = replace(payload, 'cursor-1', 'cursor-2') WHERE op = 'op'"
			);
			expect(() => roots.read()).toThrow('paged root MAC mismatch');
		}));

	it('refuses a root too large for one row with a named error, and stores nothing', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const big = { ...root(1), hashes: 'A'.repeat(2_200_000) };
			expect(() => roots.stage(big)).toThrow('over the 2199995-byte record limit');
			expect(roots.read()).toBeUndefined();
		}));

	it('stores a root for a 3072 MiB heap at 49,152 pages, and reads it back', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const pages = 49_152;
			const big: EpochRoot = {
				...root(1),
				logicalBytes: pages * PAGE,
				kind: 'space',
				hashes: Buffer.alloc(pages * 32, 7).toString('base64'),
				last: Buffer.alloc(pages, 1).toString('base64')
			};
			roots.stage(big);
			expect(roots.read()).toEqual(big);
		}));

	it('refuses a root for 50,000 pages with the named error, and stores nothing', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const pages = 50_000;
			const big: EpochRoot = {
				...root(1),
				logicalBytes: pages * PAGE,
				kind: 'space',
				hashes: Buffer.alloc(pages * 32, 7).toString('base64'),
				last: Buffer.alloc(pages, 1).toString('base64')
			};
			expect(() => roots.stage(big)).toThrow('over the 2199995-byte record limit');
			expect(roots.read()).toBeUndefined();
		}));

	it('refuses an older valid root row copied back over the current one', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			roots.stage(root(1));
			const old = sql
				.exec('SELECT epoch, payload, mac FROM cfw_pg_root WHERE op = ?', 'op')
				.toArray()[0]!;
			roots.stage(root(2, 'cursor-2'));
			sql.exec(
				'UPDATE cfw_pg_root SET epoch = ?, payload = ?, mac = ? WHERE op = ?',
				old['epoch'],
				old['payload'],
				old['mac'],
				'op'
			);
			expect(() => roots.read()).toThrow('paged root binding mismatch');
		}));

	it('refuses to stage epoch 3 over epoch 1', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			roots.stage(root(1));
			expect(() => roots.stage(root(3))).toThrow(RangeError);
		}));

	it('removes the row and the sealed binding on clear', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			roots.stage(root(1));
			roots.clear();
			expect(roots.read()).toBeUndefined();
			expect(sealed.map.has('keel-root:op')).toBe(false);
			const rows = sql.exec('SELECT COUNT(*) AS n FROM cfw_pg_root').toArray()[0];
			expect(Number(rows!['n'])).toBe(0);
		}));

	it('returns the same 32-byte key on every call and refuses a root that has lost its key', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const key = epochRootKey(sql, sealed);
			expect(key.byteLength).toBe(32);
			expect(epochRootKey(sql, sealed)).toEqual(key);

			const roots = new EpochRootStore(sql, 'op', key, sealed);
			roots.stage(root(1));
			expect(() => epochRootKey(sql, memorySealed())).toThrow(
				'sealed paged root key missing'
			);
		}));

	it('refuses a sealed root key that is not 32 bytes', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			sealed.put('keel-root-key', Buffer.alloc(16, 1).toString('base64'));
			expect(() => epochRootKey(sql, sealed)).toThrow('invalid sealed paged root key');
		}));
});

describe('EpochCheckpointAdapter', () => {
	it('refuses a page whose digest does not match the stored bytes', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const pages = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const adapter = new EpochCheckpointAdapter(pages, roots);
			pages.write(0, filled(1));
			pages.flush();

			const out = new Uint8Array(PAGE);
			expect(adapter.read(1, 0, out, adapter.hash(filled(1)))).toBe(true);
			expect(out).toEqual(filled(1));
			expect(() => adapter.read(1, 0, out, adapter.hash(filled(2)))).toThrow(
				'paged checkpoint page 0 hash mismatch'
			);
		}));

	it('reads a never-written page as zeros when its digest is the zero page digest', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const pages = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const adapter = new EpochCheckpointAdapter(pages, roots);

			const out = filled(9);
			expect(adapter.read(1, 5, out, adapter.hash(zero()))).toBe(false);
			expect(out).toEqual(zero());
			expect(() => adapter.read(1, 5, new Uint8Array(PAGE), adapter.hash(filled(1)))).toThrow(
				'paged checkpoint page 5 missing'
			);
		}));

	it('publishes a root that latest() returns with its globals, bigint included', () =>
		withSql((sql) => {
			const sealed = memorySealed();
			const pages = new EpochPageStore(sql, 'op', { poolBytes: PAGE * 4, committedEpoch: 0 });
			const roots = new EpochRootStore(sql, 'op', epochRootKey(sql, sealed), sealed);
			const adapter = new EpochCheckpointAdapter(pages, roots);
			const published: PagedStreamRoot = {
				epoch: 1,
				byteLength: PAGE * 2,
				hashes: Uint8Array.from({ length: 32 }, (_, i) => i),
				globals: { sp: 65536, heap: 9007199254740993n },
				state: 'cursor-1',
				identity: { php: 'abc' }
			};
			adapter.publish(published);
			expect(adapter.latest()).toEqual(published);
		}));
});

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

describe('EpochPageStore content dedup', () => {
	it('does not write a page again when the store already holds its content', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'dedup', {
				poolBytes: PAGE * 4,
				committedEpoch: 0
			});
			store.write(0, filled(3));
			store.flush();
			store.write(0, filled(3));
			expect(store.pendingPages).toBe(0);
			expect(store.deduped).toBe(1);
			store.flush();
			expect(store.pagesWritten).toBe(1);
		}));

	it('writes a page whose content goes back to an earlier value', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'dedup-back', {
				poolBytes: PAGE * 4,
				committedEpoch: 0
			});
			store.write(0, filled(3));
			store.flush();
			store.write(0, filled(4));
			store.flush();
			store.write(0, filled(3));
			store.flush();
			expect(store.pagesWritten).toBe(3);
			const out = new Uint8Array(PAGE);
			expect(store.readAt(3, 0, out)).toBe(true);
			expect(out).toEqual(filled(3));
		}));

	it('keeps a page out of the next epoch when the committed root digests are seeded', () =>
		withSql((sql) => {
			const first = new EpochPageStore(sql, 'seed', {
				poolBytes: PAGE * 4,
				committedEpoch: 0
			});
			first.write(0, filled(3));
			first.write(1, filled(6));
			first.flush();
			const hashes = new Uint8Array(64);
			hashes.set(sha(filled(3)), 0);
			hashes.set(sha(filled(6)), 32);
			const next = new EpochPageStore(sql, 'seed', {
				poolBytes: PAGE * 4,
				committedEpoch: 1
			});
			next.seedDigests(hashes);
			next.write(0, filled(3));
			next.write(1, filled(7));
			next.flush();
			expect(next.pagesWritten).toBe(1);
			const out = new Uint8Array(PAGE);
			expect(next.readAt(2, 0, out)).toBe(true);
			expect(out).toEqual(filled(3));
			expect(next.readAt(2, 1, out)).toBe(true);
			expect(out).toEqual(filled(7));
		}));

	it('forgets its digests when a discard drops the pages they describe', () =>
		withSql((sql) => {
			const store = new EpochPageStore(sql, 'discard', {
				poolBytes: PAGE * 4,
				committedEpoch: 0
			});
			store.write(0, filled(3));
			store.flush();
			store.write(0, filled(4));
			store.discard();
			store.write(0, filled(4));
			expect(store.pendingPages).toBe(1);
			expect(store.deduped).toBe(0);
		}));

	it('measures bytes and milliseconds per save for a slice that rewrites most pages unchanged', () =>
		withSql((sql) => {
			if ((env as { DRUPFLARE_MEASURE?: string }).DRUPFLARE_MEASURE !== '1') return;
			const pages = 240;
			// version 1 changes 16 of 240 pages; the rest are written again with the bytes they hold
			// the first 16 KiB is noise and the rest is text-like, so deflate has real work to do
			const content = (page: number, version: number) => {
				let x = ((page + 1) * 2654435) | 7;
				return Uint8Array.from({ length: PAGE }, (_, i) => {
					if (version > 0 && page % 15 === 0) return (i * 31 + version) & 255;
					if (i < 16_384) {
						x ^= x << 13;
						x ^= x >>> 17;
						x ^= x << 5;
						return x & 255;
					}
					return i % 97 === 0 ? page & 255 : 65;
				});
			};
			const digests = () => {
				const out = new Uint8Array(pages * 32);
				for (let p = 0; p < pages; p++) out.set(sha(content(p, 0)), p * 32);
				return out;
			};
			const slice = (op: string, seed: boolean) => {
				const base = new EpochPageStore(sql, op, {
					poolBytes: PAGE * 8,
					committedEpoch: 0,
					codec: deflatePageCodec()
				});
				for (let p = 0; p < pages; p++) base.write(p, content(p, 0));
				base.flush();
				const store = new EpochPageStore(sql, op, {
					poolBytes: PAGE * 8,
					committedEpoch: 1,
					codec: deflatePageCodec()
				});
				if (seed) store.seedDigests(digests());
				const next = Array.from({ length: pages }, (_, p) => content(p, 1));
				const t0 = performance.now();
				for (let p = 0; p < pages; p++) store.write(p, next[p]!);
				store.flush();
				const ms = performance.now() - t0;
				return { pagesWritten: store.pagesWritten, bytesStored: store.bytesStored, ms };
			};
			console.log(
				'measure save unseeded (before)',
				JSON.stringify(slice('measure-before', false))
			);
			console.log(
				'measure save seeded (after)',
				JSON.stringify(slice('measure-after', true))
			);
		}));
});
