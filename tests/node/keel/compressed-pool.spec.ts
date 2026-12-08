import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EpochPageStore } from '../../../src/elastic/epoch-store';
import { deflatePageCodec } from '../../../src/elastic/page-codec';
import type { SqlLike } from '../../../src/elastic/tiered-store';

/** G22: with the codec on, the pool holds stored forms, so a page evicted again stays out of SQL */
function sqlite(): SqlLike & { writes: number } {
	const db = new DatabaseSync(':memory:');
	const sql = {
		writes: 0,
		exec(q: string, ...b: unknown[]) {
			const st = db.prepare(q);
			if (/^\s*(SELECT|PRAGMA)/i.test(q)) {
				const rows = st.all(...(b as never[]));
				return { toArray: () => rows, rowsWritten: 0 };
			}
			if (/^\s*INSERT INTO cfw_pg_epoch/i.test(q)) sql.writes++;
			return { toArray: () => [], rowsWritten: Number(st.run(...(b as never[])).changes) };
		}
	};
	return sql as never;
}
const page = (fill: number) =>
	Uint8Array.from({ length: 65_536 }, (_, i) => (i % 251 === 0 ? fill : 7));

const noise = (seed: number) =>
	Uint8Array.from({ length: 65_536 }, (_, i) => ((i + seed) * 2_654_435_761) >>> 24);

describe('the compressed pool', () => {
	it('absorbs 800 evictions of 200 pages into one write per group at the flush, and reads them back', () => {
		const sql = sqlite();
		const store = new EpochPageStore(sql, 'cut', {
			poolBytes: 4 * 1_048_576,
			committedEpoch: 0,
			codec: deflatePageCodec()
		});
		for (let round = 0; round < 4; round++)
			for (let p = 0; p < 200; p++) store.write(p, page(round + p));
		expect(sql.writes).toBe(0);
		expect(store.pendingPages).toBe(200);
		expect(store.pendingBytes).toBeLessThan((200 * 65_536) / 4);
		const into = new Uint8Array(65_536);
		store.read(199, into);
		expect(into).toEqual(page(3 + 199));
		store.flush();
		expect(sql.writes).toBe(25); // 200 pages in groups of 8
		expect(store.pendingPages).toBe(0);
	});

	it('the falsifier: a raw pool of the same size writes the thrash through', () => {
		const sql = sqlite();
		const store = new EpochPageStore(sql, 'cut', {
			poolBytes: 4 * 1_048_576,
			committedEpoch: 0
		});
		for (let round = 0; round < 4; round++)
			for (let p = 0; p < 200; p++) store.write(p, page(round + p));
		expect(sql.writes).toBeGreaterThan(25);
	});

	it('keeps a zero page as an empty entry and reads it back as zeros', () => {
		const store = new EpochPageStore(sqlite(), 'cut', {
			poolBytes: 1_048_576,
			committedEpoch: 0,
			codec: deflatePageCodec()
		});
		store.write(3, new Uint8Array(65_536));
		expect(store.pendingBytes).toBe(0);
		const into = new Uint8Array(65_536).fill(9);
		store.read(3, into);
		expect(into.every((b) => b === 0)).toBe(true);
	});

	it('counts writes, encodes, decodes and spills, and calls onWrite for each write', () => {
		const store = new EpochPageStore(sqlite(), 'cut', {
			poolBytes: 64 * 1024,
			committedEpoch: 0,
			codec: deflatePageCodec()
		});
		const seen: number[] = [];
		store.onWrite = (n) => seen.push(n);
		for (let p = 0; p < 40; p++) store.write(p, noise(p));
		store.write(41, new Uint8Array(65_536));
		expect(seen).toEqual(Array.from({ length: 41 }, (_, i) => i + 1));
		expect(store.writes).toBe(41);
		expect(store.encodes).toBe(40);
		expect(store.spills).toBeGreaterThan(0);
		const before = store.decodes;
		store.read(39, new Uint8Array(65_536));
		expect(store.decodes).toBe(before + 1);
		const split = store.poolSplit();
		expect(split.dirtyBytes + split.cleanBytes).toBe(store.storedBytes);
	});
});
