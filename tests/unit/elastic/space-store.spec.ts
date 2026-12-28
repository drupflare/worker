import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { SpillBudgetSpent } from '../../../src/elastic/packed-store';
import { SpacePageStore, type SpaceHost } from '../../../src/elastic/space-store';

const PAGE = 65_536;
const PAGES = 24;

/** an in-memory capsule space with a durable side, a staged side and a crash that drops the staged one */
class FakeCapsules {
	durable = new Map<number, Uint8Array>();
	staged = new Map<number, Uint8Array>();
	flushes = 0;
	onWrite?: (index: number) => void;
	noFlush = false;
	inTransaction: boolean | undefined;
	retired = 0;
	opened: { delta?: boolean; shadow?: boolean } | undefined;

	host(): SpaceHost {
		return {
			space: (_domain, _size, opts) => {
				this.opened = opts;
				return {
					read: (index) =>
						(
							this.staged.get(index) ??
							this.durable.get(index) ??
							new Uint8Array(PAGE)
						).slice(),
					write: (index, bytes) => {
						this.onWrite?.(index);
						const had = this.staged.has(index) || this.durable.has(index);
						const partner = index ^ 1;
						// the real store leaves no entry for a zero page written to an absent key
						if (!had && bytes.every((b) => b === 0)) return;
						// a shadow alias: a first write also fills a partner key that has no entry
						if (
							opts?.shadow &&
							!had &&
							!this.staged.has(partner) &&
							!this.durable.has(partner)
						)
							this.staged.set(partner, bytes.slice());
						this.staged.set(index, bytes.slice());
					},
					retire: () => {
						this.retired++;
					}
				};
			},
			inTransaction: () => this.inTransaction as boolean,
			flush: () => {
				if (this.noFlush) return;
				for (const [index, bytes] of this.staged) this.durable.set(index, bytes);
				this.staged.clear();
				this.flushes++;
			},
			stats: () => ({
				storedBytes: this.durable.size * 1000,
				openBytes: this.staged.size * 1000,
				capsuleRows: this.flushes
			})
		};
	}

	midFlush(rand: () => number) {
		for (const [index, bytes] of [...this.staged])
			if (rand() < 0.5) {
				this.durable.set(index, bytes);
				this.staged.delete(index);
			}
	}

	crash() {
		this.staged.clear();
	}
}

function prng(seed: number) {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pageOf(rand: () => number, zero: boolean) {
	const bytes = new Uint8Array(PAGE);
	if (!zero)
		for (let i = 0; i < 64; i++)
			bytes[Math.floor(rand() * PAGE)] = 1 + Math.floor(rand() * 255);
	return bytes;
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

describe('the space page store', () => {
	it('carries on after its own commit as a fresh store seeded from that root would', () => {
		const capsules = new FakeCapsules();
		const fill = (byte: number) => new Uint8Array(PAGE).fill(byte);
		const kept = new SpacePageStore(capsules.host(), { committedEpoch: 0 });
		kept.write(1, fill(1));
		kept.write(2, fill(2));
		kept.flush();
		const first = kept.encodeLast(PAGES);
		kept.advance(1);
		expect(kept.pendingEpoch).toBe(2);
		// a second slice rewrites one page; the other keeps its committed copy
		kept.write(1, fill(3));
		const into = new Uint8Array(PAGE);
		kept.read(2, into);
		expect(into[0]).toBe(2);
		// the first root still reads its own bytes, so the slot written is not the committed one
		const older = new SpacePageStore(capsules.host(), { committedEpoch: 1 });
		older.seedLast(first);
		kept.flush();
		older.readAt(1, 1, into);
		expect(into[0]).toBe(1);
		const fresh = new SpacePageStore(capsules.host(), { committedEpoch: 2 });
		fresh.seedLast(kept.encodeLast(PAGES));
		fresh.readAt(2, 1, into);
		expect(into[0]).toBe(3);
		expect(() => kept.advance(7)).toThrow(RangeError);
		// the kept pager still reads untouched pages under the epoch it restored from
		kept.advance(2);
		kept.readAt(1, 2, into);
		expect(into[0]).toBe(2);
		expect(() => kept.readAt(3, 2, into)).toThrow(RangeError);
	});

	const fuzz = (shadow: boolean) => {
		const rand = prng(20261210);
		const capsules = new FakeCapsules();
		let epoch = 0;
		let root: string | undefined;
		let model = new Map<number, Uint8Array>();
		for (let slice = 0; slice < 150; slice++) {
			const store = new SpacePageStore(capsules.host(), { committedEpoch: epoch, shadow });
			store.seedLast(root);
			const committedState = root
				? Uint8Array.from(Buffer.from(root, 'base64'))
				: new Uint8Array(0);
			capsules.onWrite = (index) => {
				const page = index >> 1;
				const state = committedState[page] ?? 0;
				if (state !== 0)
					expect(index & 1, `page ${page} wrote its committed slot`).not.toBe(state - 1);
			};
			const view = new Map(model);
			const ops = 1 + Math.floor(rand() * 60);
			for (let op = 0; op < ops; op++) {
				const page = Math.floor(rand() * PAGES);
				const roll = rand();
				if (roll < 0.6) {
					const bytes = pageOf(rand, rand() < 0.15);
					store.write(page, bytes);
					view.set(page, bytes);
				} else if (roll < 0.9) {
					const into = new Uint8Array(PAGE);
					const want = view.get(page);
					if (want) {
						store.read(page, into);
						expect(same(into, want)).toBe(true);
					} else expect(() => store.read(page, into)).toThrow('no stored page');
				} else capsules.midFlush(rand);
			}
			const outcome = rand();
			if (outcome < 0.55) {
				store.flush();
				root = store.encodeLast(PAGES);
				epoch += 1;
				model = view;
			} else {
				if (outcome < 0.8) capsules.midFlush(rand);
				capsules.crash();
				store.discard();
			}
			const check = new SpacePageStore(capsules.host(), { committedEpoch: epoch, shadow });
			check.seedLast(root);
			for (let page = 0; page < PAGES; page++) {
				const into = new Uint8Array(PAGE);
				const found = check.readAt(epoch, page, into);
				const want = model.get(page);
				if (want) {
					expect(found, `page ${page} lost after slice ${slice}`).toBe(true);
					expect(same(into, want), `page ${page} changed after slice ${slice}`).toBe(
						true
					);
				} else expect(found).toBe(false);
			}
		}
	};

	it('never writes the slot that holds a page committed copy, and keeps every committed page through kills', () =>
		fuzz(false));

	it('keeps every committed page through kills when the space aliases a first write to its partner, zero pages included', () =>
		fuzz(true));

	it('reads a page this slice wrote before its committed copy, and a committed page it never touched', () => {
		const capsules = new FakeCapsules();
		const first = new SpacePageStore(capsules.host(), { committedEpoch: 0 });
		const a = new Uint8Array(PAGE).fill(7);
		first.write(3, a);
		first.flush();
		const root = first.encodeLast(8);
		const second = new SpacePageStore(capsules.host(), { committedEpoch: 1 });
		second.seedLast(root);
		const b = new Uint8Array(PAGE).fill(9);
		second.write(3, b);
		const into = new Uint8Array(PAGE);
		second.read(3, into);
		expect(into[0]).toBe(9);
		expect(second.readAt(1, 3, into)).toBe(true);
		expect(into[0]).toBe(7);
		expect(second.readAt(1, 4, into)).toBe(false);
	});

	it('refuses a flush that left bytes open, so a root never names pages that are not stored', () => {
		const capsules = new FakeCapsules();
		const store = new SpacePageStore(capsules.host(), { committedEpoch: 0 });
		store.write(0, new Uint8Array(PAGE).fill(1));
		capsules.noFlush = true;
		capsules.inTransaction = false;
		expect(() => store.flush()).toThrow('still open after flush');
		// inside a transaction the capsule is written at commit, so open bytes after the call are expected
		capsules.inTransaction = true;
		expect(() => store.flush()).not.toThrow();
	});

	it('refuses a root with an unknown slot state and a read at another epoch', () => {
		const store = new SpacePageStore(new FakeCapsules().host(), { committedEpoch: 2 });
		expect(() => store.seedLast(Buffer.from([0, 1, 4]).toString('base64'))).toThrow(
			'invalid page slot state'
		);
		expect(() => store.readAt(1, 0, new Uint8Array(PAGE))).toThrow('invalid epoch');
		expect(() => new SpacePageStore(new FakeCapsules().host(), { committedEpoch: -1 })).toThrow(
			'invalid page store limits'
		);
	});

	it('counts bytes with the open capsule and stops at the row budget', () => {
		const capsules = new FakeCapsules();
		const store = new SpacePageStore(capsules.host(), { committedEpoch: 0, rowBudget: 1 });
		for (let page = 0; page < 8; page++) store.write(page, new Uint8Array(PAGE).fill(page + 1));
		expect(store.bytesStored).toBe(8000);
		expect(store.pagesWritten).toBe(8);
		expect(store.distinctWritten).toBe(8);
		expect(store.pendingBytes).toBe(0);
		expect(() => store.flush()).toThrow(SpillBudgetSpent);
	});

	it('passes the delta and shadow options to the space and keeps shadow off by default', () => {
		const plain = new FakeCapsules();
		new SpacePageStore(plain.host(), { committedEpoch: 0 });
		expect(plain.opened).toEqual({ delta: true });
		const shadowed = new FakeCapsules();
		new SpacePageStore(shadowed.host(), { committedEpoch: 0, shadow: true, delta: false });
		expect(shadowed.opened).toEqual({ delta: false, shadow: true });
	});

	it('asks for a retire on the space and nothing else', () => {
		const capsules = new FakeCapsules();
		const store = new SpacePageStore(capsules.host(), { committedEpoch: 0 });
		store.retire();
		expect(capsules.retired).toBe(1);
	});
});

const CAPSULES = (env as { DURABLEDB_STORE?: string }).DURABLEDB_STORE === 'capsules';

type CapsuleHost = SpaceHost & { flush(): void; inTransaction(): boolean };

describe.skipIf(!CAPSULES)('the space page store over a real capsule space', () => {
	it('keeps every committed page through commits, failed cuts and kills, 60 slices, seed 20261210', async () => {
		const stub = env.SITE.get(env.SITE.newUniqueId());
		await runInDurableObject(stub, async (instance) => {
			const obj = instance as unknown as {
				fragment: CapsuleHost;
				ctx: { storage: { transactionSync<T>(fn: () => T): T; sync(): Promise<void> } };
			};
			const fragment = obj.fragment;
			const storage = obj.ctx.storage;
			const rand = prng(20261210);
			const endings = { commit: 0, throw: 0, kill: 0, lost: 0 };
			let epoch = 0;
			let root: string | undefined;
			let model = new Map<number, Uint8Array>();
			for (let slice = 0; slice < 60; slice++) {
				const store = new SpacePageStore(fragment, { committedEpoch: epoch });
				store.seedLast(root);
				const view = new Map(model);
				const ops = 1 + Math.floor(rand() * 60);
				for (let op = 0; op < ops; op++) {
					const page = Math.floor(rand() * PAGES);
					if (rand() < 0.6) {
						const bytes = pageOf(rand, rand() < 0.15);
						store.write(page, bytes);
						view.set(page, bytes);
					} else {
						const into = new Uint8Array(PAGE);
						const want = view.get(page);
						if (want) {
							store.read(page, into);
							expect(same(into, want)).toBe(true);
						} else expect(() => store.read(page, into)).toThrow('no stored page');
					}
				}
				const outcome = rand();
				if (outcome < 0.5) {
					endings.commit++;
					try {
						root = storage.transactionSync(() => {
							store.flush();
							return store.encodeLast(PAGES);
						});
					} catch (e) {
						console.log(
							`SPACE commit failed at slice ${slice} stats ${JSON.stringify(fragment.stats())}`
						);
						throw e;
					}
					expect(fragment.stats().openBytes ?? 0).toBe(0);
					epoch += 1;
					model = view;
				} else if (outcome < 0.7) {
					endings['throw']!++;
					const before = root;
					expect(() =>
						storage.transactionSync(() => {
							store.flush();
							store.encodeLast(PAGES);
							throw new Error('simulated slice failure');
						})
					).toThrow('simulated slice failure');
					expect(root).toBe(before);
					store.discard();
				} else if (outcome < 0.85) {
					endings['kill']!++;
					await storage.sync();
					store.discard();
				} else {
					endings['lost']!++;
					expect(fragment.inTransaction()).toBe(false);
					fragment.flush();
					store.discard();
				}
				const check = new SpacePageStore(fragment, { committedEpoch: epoch });
				check.seedLast(root);
				for (let page = 0; page < PAGES; page++) {
					const into = new Uint8Array(PAGE);
					const found = check.readAt(epoch, page, into);
					const want = model.get(page);
					if (want) {
						expect(found, `page ${page} lost after slice ${slice}`).toBe(true);
						expect(same(into, want), `page ${page} changed after slice ${slice}`).toBe(
							true
						);
					} else expect(found).toBe(false);
				}
			}
			console.log(
				`SPACE fuzz endings ${JSON.stringify(endings)} stats ${JSON.stringify(fragment.stats())}`
			);
		});
	}, 60_000);
});
