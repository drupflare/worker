import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
	GROUP_PAGES,
	PACKED_TABLE,
	PackedPageStore,
	SpillBudgetSpent
} from '../../../src/elastic/packed-store';
import type { SqlLike } from '../../../src/elastic/tiered-store';

const PAGE = 4096;
const CHURN = 99 * GROUP_PAGES;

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

/** a write to a page in another group, which pushes the pool past its budget */
const churn = (store: PackedPageStore) => store.write(CHURN, filled(9));

/** mulberry32, so the random workload is the same on every run */
function prng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe('PackedPageStore', () => {
	it('round-trips every page state, a zero page included', () =>
		withSql((sql) => {
			const store = new PackedPageStore(sql, 'rt', { poolBytes: PAGE });
			const read = (page: number) => {
				const out = new Uint8Array(PAGE).fill(7);
				store.read(page, out);
				return out;
			};
			const column = () =>
				sql
					.exec(`SELECT p0 AS b FROM ${PACKED_TABLE} WHERE op = 'rt' AND grp = 0`)
					.toArray()[0]!['b'];

			store.write(0, zero());
			churn(store);
			expect(read(0)).toEqual(zero());
			expect(column()).toBeNull();

			store.write(0, filled(1));
			churn(store);
			expect(read(0)).toEqual(filled(1));

			store.write(0, filled(2));
			churn(store);
			expect(read(0)).toEqual(filled(2));

			store.write(0, zero());
			churn(store);
			expect(read(0)).toEqual(zero());
			expect(column()).toBeNull();
		}));

	it('reads one column for a fault that is not sequential', () =>
		withSql((sql) => {
			const seen: string[] = [];
			const spy: SqlLike = {
				exec(query, ...bindings) {
					seen.push(query);
					return sql.exec(query, ...bindings);
				}
			};
			const store = new PackedPageStore(spy, 'col', { poolBytes: PAGE });
			store.write(3, filled(5));
			churn(store);
			seen.length = 0;
			store.read(3, new Uint8Array(PAGE));
			const selects = seen.filter((q) => q.startsWith('SELECT'));
			expect(selects).toHaveLength(1);
			expect(selects[0]).toContain('SELECT p3 AS b');
			expect(selects[0]).not.toContain('p0');
		}));

	it('writes one row for a group of eight dirty pages', () =>
		withSql((sql) => {
			const store = new PackedPageStore(sql, 'grp', { poolBytes: GROUP_PAGES * PAGE });
			for (let p = 0; p < GROUP_PAGES; p++) store.write(p, filled(p + 1));
			expect(store.spillWrites).toBe(0);
			store.write(GROUP_PAGES, filled(40));
			expect(store.spillWrites).toBe(1);
			const count = sql
				.exec(`SELECT COUNT(*) AS n FROM ${PACKED_TABLE} WHERE op = 'grp'`)
				.toArray()[0]!['n'];
			expect(count).toBe(1);
			for (let p = 0; p < GROUP_PAGES; p++) {
				const out = new Uint8Array(PAGE);
				store.read(p, out);
				expect(out).toEqual(filled(p + 1));
			}
		}));

	it('throws SpillBudgetSpent once its row budget is written', () =>
		withSql((sql) => {
			const store = new PackedPageStore(sql, 'budget', { poolBytes: PAGE, rowBudget: 1 });
			store.write(0, filled(1));
			store.write(GROUP_PAGES, filled(2));
			expect(store.spillWrites).toBe(1);
			expect(() => store.write(2 * GROUP_PAGES, filled(3))).toThrow(SpillBudgetSpent);
		}));

	it('reads what an in-memory store reads on a seeded random workload', () =>
		withSql((sql) => {
			const store = new PackedPageStore(sql, 'rand', { poolBytes: 3 * PAGE });
			const reference = new Map<number, Uint8Array>();
			const rand = prng(0x5eed);
			const bytes = () => {
				const out = new Uint8Array(PAGE);
				if (rand() < 0.2) return out;
				for (let i = 0; i < PAGE; i += 4) out[i] = Math.floor(rand() * 256);
				return out;
			};
			for (let step = 0; step < 600; step++) {
				const page = Math.floor(rand() * 64);
				if (rand() < 0.5) {
					const value = bytes();
					reference.set(page, value);
					store.write(page, value);
				} else if (reference.has(page)) {
					const out = new Uint8Array(PAGE);
					store.read(page, out);
					expect(out).toEqual(reference.get(page));
				}
			}
			for (const [page, value] of reference) {
				const out = new Uint8Array(PAGE);
				store.read(page, out);
				expect(out).toEqual(value);
			}
			expect(store.spillWrites).toBeGreaterThan(0);
		}));

	it('restores a group written in two passes byte for byte', () =>
		withSql((sql) => {
			const first = new PackedPageStore(sql, 'two', { poolBytes: PAGE });
			for (let p = 0; p < 4; p++) first.write(p, filled(p + 1));
			churn(first);
			first.write(2, zero());
			first.write(5, filled(60));
			churn(first);

			const restored = new PackedPageStore(sql, 'two', { poolBytes: PAGE });
			const expected = [filled(1), filled(2), zero(), filled(4), zero(), filled(60)];
			expected.forEach((value, p) => {
				const out = new Uint8Array(PAGE).fill(3);
				restored.read(p, out);
				expect(out).toEqual(value);
			});
		}));

	it('flushes the group with the most dirty pages, and writes it once', () =>
		withSql((sql) => {
			const store = new PackedPageStore(sql, 'victim', { poolBytes: GROUP_PAGES * PAGE });
			for (const p of [0, 1, 2]) store.write(p, filled(p + 1));
			for (let p = GROUP_PAGES; p < GROUP_PAGES + 5; p++) store.write(p, filled(p));
			expect(store.spillWrites).toBe(0);
			store.write(2 * GROUP_PAGES, filled(40));
			expect(store.spillWrites).toBe(1);
			const groups = sql
				.exec(`SELECT grp FROM ${PACKED_TABLE} WHERE op = 'victim' ORDER BY grp`)
				.toArray()
				.map((r) => r['grp']);
			expect(groups).toEqual([1]);
			const reads = store.spillReads;
			const out = new Uint8Array(PAGE);
			store.read(GROUP_PAGES + 4, out);
			expect(out).toEqual(filled(GROUP_PAGES + 4));
			expect(store.spillReads).toBe(reads);
		}));
});
