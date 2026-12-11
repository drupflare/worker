import type { PagedGuest, PageSource } from '@gmitch215/folio/continuation';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { spaceCutOn } from '../../../src/do/paged-cut';
import {
	loadPagedStreaming,
	PagedStreamError,
	savePagedStreaming,
	type StreamCutOptions
} from '../../../src/do/paged-stream';
import type { PagedStreamRoot, PagedStreamStore } from '../../../src/elastic/epoch-types';
import { Pager, type PageStore } from '../../../src/elastic/pager';
import type { SiteEnv } from '../../../src/env';

const PAGE = 65536;

const sha256 = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());

const same = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

// the store keeps flushed pages per epoch; write buffers into the pending epoch's pool until flush
function fakeStore() {
	const versions = new Map<number, Map<number, Uint8Array>>();
	const pool = new Map<number, Uint8Array>();
	let root: PagedStreamRoot | undefined;
	let pending = 1;
	const store: PagedStreamStore = {
		latest: () => root,
		write(page, bytes) {
			pool.set(page, bytes.slice());
		},
		flush() {
			const rows = versions.get(pending) ?? new Map<number, Uint8Array>();
			for (const [page, bytes] of pool) rows.set(page, bytes);
			pool.clear();
			versions.set(pending, rows);
		},
		hash: sha256,
		read(epoch, page, into, digest) {
			for (let at = epoch; at >= 1; at--) {
				const bytes = versions.get(at)?.get(page);
				if (!bytes) continue;
				if (!same(sha256(bytes), digest)) throw new Error('hash mismatch');
				into.set(bytes);
				return true;
			}
			return false;
		},
		publish(value) {
			root = value;
			pending = value.epoch + 1;
		}
	};
	return { store, pool, versions };
}

// identity pages 0 and 1 live in memory; heap pages 2 to 7 live in a map, and dirty ones go to the store on flush
class FakeGuest implements PagedGuest {
	readonly memory = new WebAssembly.Memory({ initial: 4 });
	readonly identityRanges: readonly (readonly [number, number])[] = [[0, 2]];
	logicalBytes = 8 * PAGE;
	readonly pages = new Map<number, Uint8Array>();
	private readonly touched = new Set<number>();
	private readonly dirty = new Set<number>();
	base?: PageSource;

	constructor(private readonly sink?: PagedStreamStore) {}

	flush() {
		for (const page of this.dirty) this.sink!.write(page, this.pages.get(page)!);
		this.dirty.clear();
	}
	written() {
		return [...this.touched].sort((a, b) => a - b);
	}
	mark() {
		this.touched.clear();
	}
	readPage(page: number, into: Uint8Array) {
		into.set(this.pages.get(page) ?? new Uint8Array(PAGE));
	}
	attach(base: PageSource, logicalBytes: number) {
		this.base = base;
		this.logicalBytes = logicalBytes;
		this.pages.clear();
		this.dirty.clear();
		this.touched.clear();
	}
	put(page: number, value: number) {
		this.pages.set(page, new Uint8Array(PAGE).fill(value));
		this.dirty.add(page);
		this.touched.add(page);
	}
}

// every logical page as the guest sees it: identity from memory, heap from the pager or the restore source
function image(guest: FakeGuest): Uint8Array[] {
	return Array.from({ length: guest.logicalBytes / PAGE }, (_, page) => {
		const out = new Uint8Array(PAGE);
		if (page < 2) out.set(new Uint8Array(guest.memory.buffer, page * PAGE, PAGE));
		else if (guest.base) guest.base.read(page, out);
		else guest.readPage(page, out);
		return out;
	});
}

function differing(a: Uint8Array[], b: Uint8Array[]): number[] {
	return a.flatMap((page, i) => (same(page, b[i]!) ? [] : [i]));
}

// toEqual over 64 KiB typed arrays is slow; compare the pages by hand and report the indexes
function expectSame(restored: FakeGuest, source: FakeGuest) {
	expect(differing(image(restored), image(source))).toEqual([]);
}

function codeOf(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return error instanceof PagedStreamError ? error.code : undefined;
	}
	return undefined;
}

function seeded(options: StreamCutOptions = {}) {
	const fake = fakeStore();
	const guest = new FakeGuest(fake.store);
	new Uint8Array(guest.memory.buffer)[5] = 9;
	guest.put(3, 7);
	savePagedStreaming(fake.store, guest, options).committed();
	return { fake, guest };
}

// the mutant: the store drains before the guest writes its frames, and nothing drains after them
function cutDrainingFirst(store: PagedStreamStore, guest: FakeGuest) {
	const flush = guest.flush.bind(guest);
	guest.flush = () => {
		store.flush();
		flush();
	};
	try {
		return savePagedStreaming({ ...store, flush() {} }, guest);
	} finally {
		guest.flush = flush;
	}
}

describe('savePagedStreaming and loadPagedStreaming', () => {
	it('restores identity and heap pages equal to the cut over two cuts', () => {
		const fake = fakeStore();
		const guest = new FakeGuest(fake.store);
		new Uint8Array(guest.memory.buffer)[5] = 9;
		guest.put(3, 7);
		savePagedStreaming(fake.store, guest).committed();
		const first = new FakeGuest();
		loadPagedStreaming(fake.store, first, { expectEpoch: 1 });
		expectSame(first, guest);

		guest.put(3, 0);
		guest.put(4, 12);
		savePagedStreaming(fake.store, guest).committed();
		const second = new FakeGuest();
		expect(loadPagedStreaming(fake.store, second, { expectEpoch: 2 })?.epoch).toBe(2);
		expectSame(second, guest);
	});

	it('skips unchanged identity pages on a later cut and writes exactly the changed one', () => {
		const fake = fakeStore();
		const writes: number[] = [];
		const store: PagedStreamStore = {
			...fake.store,
			write(page, bytes) {
				writes.push(page);
				fake.store.write(page, bytes);
			}
		};
		const guest = new FakeGuest(store);
		new Uint8Array(guest.memory.buffer)[5] = 9;
		guest.put(3, 7);
		savePagedStreaming(store, guest).committed();
		writes.length = 0;

		guest.put(4, 12);
		const second = savePagedStreaming(store, guest);
		second.committed();
		expect(second.identityWritten).toBe(0);
		expect(writes).toEqual([4]);
		const restoredSecond = new FakeGuest();
		loadPagedStreaming(store, restoredSecond, { expectEpoch: 2 });
		expectSame(restoredSecond, guest);

		new Uint8Array(guest.memory.buffer)[PAGE + 7] = 3;
		writes.length = 0;
		const third = savePagedStreaming(store, guest);
		third.committed();
		expect(third.identityWritten).toBe(1);
		expect(writes).toEqual([1]);
		const restoredThird = new FakeGuest();
		loadPagedStreaming(store, restoredThird, { expectEpoch: 3 });
		expectSame(restoredThird, guest);
	});

	it('an order mutant that drains the store before the guest writes fails on exactly the pooled pages', () => {
		const mutant = fakeStore();
		const mutantGuest = new FakeGuest(mutant.store);
		new Uint8Array(mutantGuest.memory.buffer)[5] = 9;
		new Uint8Array(mutantGuest.memory.buffer)[PAGE + 5] = 4;
		mutantGuest.put(3, 7);
		cutDrainingFirst(mutant.store, mutantGuest);
		const pooled = [...mutant.pool.keys()].sort((a, b) => a - b);
		expect(pooled).toEqual([0, 1, 3]);
		const mutantRestore = new FakeGuest();
		loadPagedStreaming(mutant.store, mutantRestore, { expectEpoch: 1 });
		expect(differing(image(mutantRestore), image(mutantGuest))).toEqual(pooled);

		const real = fakeStore();
		const realGuest = new FakeGuest(real.store);
		new Uint8Array(realGuest.memory.buffer)[5] = 9;
		new Uint8Array(realGuest.memory.buffer)[PAGE + 5] = 4;
		realGuest.put(3, 7);
		savePagedStreaming(real.store, realGuest).committed();
		const realRestore = new FakeGuest();
		loadPagedStreaming(real.store, realRestore, { expectEpoch: 1 });
		expect(differing(image(realRestore), image(realGuest))).toEqual([]);
	});

	it('refuses a tampered page on its first read through the attached source', () => {
		const { fake } = seeded();
		fake.versions.get(1)!.set(3, new Uint8Array(PAGE).fill(8));
		const restored = new FakeGuest();
		loadPagedStreaming(fake.store, restored, { expectEpoch: 1 });
		expect(() => restored.base!.read(3, new Uint8Array(PAGE))).toThrow('hash mismatch');
	});

	it('refuses a restore with a different identity, a different epoch or different globals', () => {
		const withIdentity = seeded({ identity: { build: 'a' } }).fake;
		expect(
			codeOf(() =>
				loadPagedStreaming(withIdentity.store, new FakeGuest(), {
					identity: { build: 'b' }
				})
			)
		).toBe('identity');
		expect(codeOf(() => loadPagedStreaming(withIdentity.store, new FakeGuest()))).toBe(
			'identity'
		);

		const plain = seeded().fake;
		expect(
			codeOf(() => loadPagedStreaming(plain.store, new FakeGuest(), { expectEpoch: 2 }))
		).toBe('epoch');

		const counter = new WebAssembly.Global({ value: 'i32', mutable: true }, 1);
		const globals = seeded({ globals: { counter } }).fake;
		expect(
			codeOf(() =>
				loadPagedStreaming(globals.store, new FakeGuest(), {
					globals: { other: new WebAssembly.Global({ value: 'i32', mutable: true }, 1) }
				})
			)
		).toBe('globals');
	});

	it('refuses a root whose hashes do not cover its pages', () => {
		const { fake } = seeded();
		const bad = {
			...fake.store,
			latest: () => ({ ...fake.store.latest()!, hashes: new Uint8Array(31) })
		};
		expect(codeOf(() => loadPagedStreaming(bad, new FakeGuest()))).toBe('manifest');
	});

	it('refuses a cut when the store digest is not 32 bytes', () => {
		const fake = fakeStore();
		const guest = new FakeGuest(fake.store);
		guest.put(3, 7);
		const short = { ...fake.store, hash: () => new Uint8Array(31) };
		expect(codeOf(() => savePagedStreaming(short, guest))).toBe('hash');
	});

	it('refuses a cut on a guest that shrank below the previous root', () => {
		const { fake, guest } = seeded();
		guest.logicalBytes = 4 * PAGE;
		expect(codeOf(() => savePagedStreaming(fake.store, guest))).toBe('size');
	});

	it('refuses a heap page outside the logical space', () => {
		const fake = fakeStore();
		const guest = new FakeGuest(fake.store);
		guest.put(9, 1);
		expect(() => savePagedStreaming(fake.store, guest)).toThrow(RangeError);
	});

	it('marks the guest committed only when the cut is committed', () => {
		const fake = fakeStore();
		const guest = new FakeGuest(fake.store);
		guest.put(3, 7);
		const cut = savePagedStreaming(fake.store, guest);
		expect(guest.written()).toEqual([3]);
		cut.committed();
		expect(guest.written()).toEqual([]);
	});

	it('restores a mutable i32 global to the value it had at the cut', () => {
		const counter = new WebAssembly.Global({ value: 'i32', mutable: true }, 5);
		const fake = fakeStore();
		const guest = new FakeGuest(fake.store);
		counter.value = 77;
		savePagedStreaming(fake.store, guest, { globals: { counter } }).committed();
		const restored = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
		loadPagedStreaming(fake.store, new FakeGuest(), { globals: { counter: restored } });
		expect(restored.value).toBe(77);
	});

	it('gives pages added since the last cut a zero digest when the guest did not write them', () => {
		const { fake, guest } = seeded();
		guest.logicalBytes = 10 * PAGE;
		savePagedStreaming(fake.store, guest).committed();
		const root = fake.store.latest()!;
		expect(root.byteLength).toBe(10 * PAGE);
		const zero = sha256(new Uint8Array(PAGE));
		for (const page of [8, 9]) {
			expect(root.hashes.subarray(page * 32, (page + 1) * 32)).toEqual(zero);
		}
		const restored = new FakeGuest();
		loadPagedStreaming(fake.store, restored, { expectEpoch: 2 });
		expectSame(restored, guest);
	});
});

// the real pager over 12 logical pages: identity 0 and 1, the table at 2, heap 3 to 11 in 4 frames
function realPager(store: PageStore) {
	const memory = new WebAssembly.Memory({ initial: 16 });
	const pager = new Pager({
		memory,
		layout: {
			tableBits: 8,
			tableBase: 2 * PAGE,
			identity: [[0, 2]],
			heapStart: 3,
			frameRuns: [[4, 8]]
		},
		frames: 4,
		store,
		logicalBytes: 12 * PAGE
	});
	return { pager, memory };
}

describe('a restored pager is clean until PHP writes a page', () => {
	it('restores more pages than frames and flushes no page bytes', () => {
		const writes: number[] = [];
		const { pager } = realPager({
			storedBytes: 0,
			read: () => undefined,
			write: (page) => writes.push(page)
		});
		pager.attach(
			{
				read(page, into) {
					if (page < 3 || page > 11) return false;
					into.fill(page);
					return true;
				}
			},
			12 * PAGE
		);
		for (let page = 3; page <= 11; page++) pager.base(page);
		expect(pager.counts.evictions).toBeGreaterThan(0);
		pager.flush();
		expect(writes).toEqual([]);
		expect(pager.written()).toEqual([]);
	});

	it('a cut with no new dirty page writes no page bytes, and a dirtied page writes one', () => {
		const writes: number[] = [];
		const fake = fakeStore();
		const counted: PagedStreamStore = {
			...fake.store,
			write(page, bytes) {
				writes.push(page);
				fake.store.write(page, bytes);
			}
		};
		const pageStore: PageStore = {
			storedBytes: 0,
			read: () => {
				throw new Error('a restored pager read a page it never wrote');
			},
			write: (page, bytes) => counted.write(page, bytes)
		};
		const first = realPager(pageStore);
		for (const page of [3, 4, 5]) {
			const at = first.pager.base(page, true);
			new Uint8Array(first.memory.buffer).fill(page + 1, at, at + PAGE);
		}
		savePagedStreaming(counted, first.pager as never).committed();
		writes.length = 0;

		const second = realPager(pageStore);
		loadPagedStreaming(fake.store, second.pager as never, { expectEpoch: 1 });
		for (let page = 3; page <= 11; page++) second.pager.base(page);
		expect(second.pager.counts.evictions).toBeGreaterThan(0);
		const cut = savePagedStreaming(counted, second.pager as never);
		cut.committed();
		expect(cut.identityWritten).toBe(0);
		expect(cut.pagesHashed).toBe(0);
		expect(writes).toEqual([]);

		const at = second.pager.base(4, true);
		new Uint8Array(second.memory.buffer)[at] = 0xee;
		savePagedStreaming(counted, second.pager as never).committed();
		expect(writes).toEqual([4]);
	});
});

describe('spaceCutOn', () => {
	const env = (space?: string) => ({ KEEL_SPACE: space }) as unknown as SiteEnv;

	it('uses a space for a new chain when one is available and KEEL_SPACE is not 0', () => {
		expect(spaceCutOn(env(), undefined, true)).toBe(true);
		expect(spaceCutOn(env('1'), undefined, true)).toBe(true);
		expect(spaceCutOn(env('0'), undefined, true)).toBe(false);
	});

	it('falls back to the epoch store when no space is available, even for KEEL_SPACE=1', () => {
		expect(spaceCutOn(env(), undefined, false)).toBe(false);
		expect(spaceCutOn(env('1'), undefined, false)).toBe(false);
		expect(spaceCutOn(env())).toBe(false);
	});

	it('keeps the mode an open chain began with, whatever the env says now', () => {
		expect(spaceCutOn(env('0'), { paged: { space: true } }, false)).toBe(true);
		expect(spaceCutOn(env(), { paged: {} }, true)).toBe(false);
	});
});
