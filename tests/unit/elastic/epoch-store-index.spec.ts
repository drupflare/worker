import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { EpochPageStore } from '../../../src/elastic/epoch-store';
import type { SqlLike } from '../../../src/elastic/tiered-store';

/** the stale-epoch delete leaves the boot path, and a read is one row at any epoch */
type Recorded = SqlLike & { queries: string[] };

/** runs `fn` with the real ctx.storage.sql of a Durable Object, recording every statement */
async function withSql<T>(fn: (sql: Recorded) => T): Promise<T> {
	const stub = env.SITE.get(env.SITE.newUniqueId());
	return runInDurableObject(stub, (instance) => {
		const real = (instance as unknown as { ctx: { storage: { sql: SqlLike } } }).ctx.storage
			.sql;
		const queries: string[] = [];
		const sql = {
			queries,
			exec: (query: string, ...bindings: unknown[]) => {
				queries.push(query);
				return real.exec(query, ...bindings);
			}
		} as unknown as Recorded;
		return fn(sql);
	});
}

const page = (fill: number) => new Uint8Array(65536).fill(fill);

/** one committed epoch: a fresh store over the last committed epoch writes `pages` and flushes */
function epoch(sql: SqlLike, committed: number, pages: Record<number, number>, seed?: string) {
	const store = new EpochPageStore(sql, 'cut', { poolBytes: 1 << 20, committedEpoch: committed });
	store.seedLast(seed);
	for (const [p, fill] of Object.entries(pages)) store.write(Number(p), page(fill));
	store.flush();
	return store.encodeLast(16);
}

describe('the epoch store on the paged boot path', () => {
	it("deletes a lost attempt's rows on first use, not in the constructor", async () => {
		await withSql((sql) => {
			epoch(sql, 0, { 1: 1 });
			epoch(sql, 1, { 1: 2 }); // a lost attempt: epoch 2 never published
			sql.queries.length = 0;
			const store = new EpochPageStore(sql, 'cut', { poolBytes: 1 << 20, committedEpoch: 1 });
			expect(sql.queries.some((q) => q.startsWith('DELETE'))).toBe(false);
			const into = new Uint8Array(65536);
			store.read(1, into);
			expect(into[0]).toBe(1); // the epoch-1 bytes, not the lost attempt's
			expect(store.staleRowsDeleted).toBe(1);
			expect(sql.queries.filter((q) => q.startsWith('DELETE'))).toHaveLength(1);
		});
	});
});

describe('the last-write index', () => {
	it('reads a page last written at epoch 1 with one point query at epoch 60', async () => {
		await withSql((sql) => {
			let seed = epoch(sql, 0, { 3: 7 });
			for (let e = 1; e < 60; e++) seed = epoch(sql, e, { 4: e % 250 }, seed); // same group
			const store = new EpochPageStore(sql, 'cut', {
				poolBytes: 1 << 20,
				committedEpoch: 60
			});
			store.seedLast(seed);
			sql.queries.length = 0;
			const into = new Uint8Array(65536);
			expect(store.readAt(60, 3, into)).toBe(true);
			expect(into[0]).toBe(7);
			expect(sql.queries.filter((q) => q.includes('ORDER BY epoch DESC'))).toHaveLength(0);
			expect(sql.queries.filter((q) => q.includes('AND epoch = ?'))).toHaveLength(1);
		});
	});

	it('falls back to the scan without an index (the falsifier) and returns the same bytes', async () => {
		await withSql((sql) => {
			epoch(sql, 0, { 3: 7 });
			for (let e = 1; e < 60; e++) epoch(sql, e, { 4: e % 250 });
			const store = new EpochPageStore(sql, 'cut', {
				poolBytes: 1 << 20,
				committedEpoch: 60
			});
			sql.queries.length = 0;
			const into = new Uint8Array(65536);
			expect(store.readAt(60, 3, into)).toBe(true);
			expect(into[0]).toBe(7);
			expect(sql.queries.filter((q) => q.includes('ORDER BY epoch DESC'))).toHaveLength(1);
		});
	});

	it('merges a seed instead of replacing it, so a page this slice wrote keeps its new epoch', async () => {
		await withSql((sql) => {
			const seed = epoch(sql, 0, { 5: 1 });
			const store = new EpochPageStore(sql, 'cut', { poolBytes: 0, committedEpoch: 1 });
			store.seedLast(seed);
			store.write(5, page(2)); // pool of 0 bytes: flushed at once, at epoch 2
			store.seedLast(seed); // what latest() does again at the cut
			const last = new Uint32Array(
				Uint8Array.from(Buffer.from(store.encodeLast(16), 'base64')).buffer
			);
			expect(last[5]).toBe(2);
		});
	});
});
