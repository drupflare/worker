import { isZeroPage } from '@gmitch215/folio/derived';
import { SpillBudgetSpent } from './packed-store';
import type { PageStore } from './pager';

const PAGE = 65_536;
/** the capsule domain a paged chain keeps its pages in; domain 0 is the SQLite file */
export const SPACE_DOMAIN = 1;
/** pages written between two `onPagesWritten` calls, the size of an epoch store's group row */
const NOTE_EVERY = 8;

/** the page domain of a capsule store, as `fragment.space()` hands it out */
export interface SpaceLike {
	read(page: number): Uint8Array;
	write(page: number, bytes: Uint8Array): void;
	retire(): void;
}

/** the part of durabledb's fragment runtime the store uses */
export interface SpaceHost {
	space(
		domain: number,
		pageSize: number,
		opts?: { delta?: boolean; shadow?: boolean }
	): SpaceLike;
	flush(): void;
	/** whether a transaction is open, in which the runtime writes the capsule at commit; absent on an older runtime */
	inTransaction?(): boolean;
	stats(): {
		storedBytes?: number | null;
		openBytes?: number | null;
		capsuleRows?: number | null;
	};
}

/**
 * A page's state in a root: 0 never written, 1 or 2 the slot (0 or 1) that holds its committed copy,
 * 3 an all-zero page, which is never stored. A zero page leaving no entry in the space would let a
 * shadow alias of its partner slot overwrite what a root names as committed, so it names no slot.
 */
const ABSENT = 0;
const ZERO = 3;

/**
 * Pages of one paged operation in a durabledb capsule space. Logical page p lives at space page 2p
 * (slot 0) or 2p + 1 (slot 1). The root names the slot that holds each page's committed copy, and a
 * slice only ever writes the other slot, so a killed or overrun slice cannot touch a committed page.
 */
export class SpacePageStore implements PageStore {
	/** tells a root of this store from an epoch store's */
	readonly kind = 'space' as const;
	/** called with the cumulative pages written, every few writes */
	onPagesWritten?: (total: number) => void;
	/** unused: a space has no rows of a lost attempt to delete */
	onStaleDelete?: (rows: number) => void;
	/** called after every `write`, for a sampled trace */
	onWrite?: (writes: number) => void;
	/** called after every page read from the space with the running count */
	onDecode?: (decodes: number) => void;
	/** a space deletes nothing at first use */
	staleRowsDeleted = 0;
	/** bytes this slice put in capsules, open one included, after the codec; sampled every few writes */
	bytesStored = 0;
	/** the raw page bytes those stand for */
	bytesRaw = 0;
	/** capsule rows read by faults; reads are served by the store, so this counts calls */
	rowsRead = 0;
	/** pages handed to `write` */
	writes = 0;
	/** pages encoded by a write; the capsule store encodes at write */
	encodes = 0;
	/** pages decoded by a read */
	decodes = 0;
	/** the store has no pool to spill */
	spills = 0;
	/** capsule rows this slice wrote */
	rowsWritten = 0;
	/** the most open-capsule bytes seen at a sample */
	peakBytes = 0;
	/** the epoch the cut publishes: committedEpoch + 1 */
	pendingEpoch: number;
	/** the epoch this store opened at, the oldest a reader may name */
	private readonly oldestEpoch: number;
	private committed: Uint8Array = new Uint8Array(0);
	private readonly pending = new Map<number, 0 | 1 | 'zero'>();
	private readonly written = new Set<number>();
	private readonly space: SpaceLike;
	private baseline: { stored: number; rows: number };
	private open = 0;

	constructor(
		private readonly host: SpaceHost,
		private options: {
			committedEpoch: number;
			rowBudget?: number;
			delta?: boolean;
			shadow?: boolean;
			/** @internal a test seam: store all-zero pages in the space too, to prove the space is safe without the zero state */
			storeZeroPages?: boolean;
		}
	) {
		if (!Number.isSafeInteger(options.committedEpoch) || options.committedEpoch < 0)
			throw new RangeError('invalid page store limits');
		this.pendingEpoch = options.committedEpoch + 1;
		this.oldestEpoch = options.committedEpoch;
		this.space = host.space(SPACE_DOMAIN, PAGE, {
			delta: options.delta !== false,
			...(options.shadow === true ? { shadow: true } : {})
		});
		const at = host.stats();
		this.baseline = { stored: at.storedBytes ?? 0, rows: at.capsuleRows ?? 0 };
	}

	/** a chain that starts over drops what an earlier chain left; the tombstone rides the next flush */
	retire() {
		this.space.retire();
	}

	/** loads the committed state of every page from a root's `last` field, one byte per page */
	seedLast(encoded: string | undefined) {
		this.committed = encoded
			? Uint8Array.from(Buffer.from(encoded, 'base64'))
			: new Uint8Array(0);
		for (const state of this.committed)
			if (state > ZERO) throw new RangeError('invalid page slot state');
	}

	/** the committed state this cut publishes: this slice's slots over the root's, for the first `pages` */
	encodeLast(pages: number): string {
		const out = new Uint8Array(pages);
		for (let page = 0; page < pages; page++) {
			const held = this.pending.get(page);
			out[page] =
				held === 'zero'
					? ZERO
					: held !== undefined
						? held + 1
						: (this.committed[page] ?? ABSENT);
		}
		return Buffer.from(out).toString('base64');
	}

	/** the cut of `pendingEpoch` committed, so this slice's slots are now the committed ones */
	advance(committed: number) {
		if (committed !== this.pendingEpoch)
			throw new RangeError('advance past an unwritten epoch');
		let pages = this.committed.length;
		for (const page of this.pending.keys()) if (page >= pages) pages = page + 1;
		this.committed = Uint8Array.from(Buffer.from(this.encodeLast(pages), 'base64'));
		this.pending.clear();
		this.written.clear();
		this.options = { ...this.options, committedEpoch: committed };
		this.pendingEpoch = committed + 1;
		const at = this.host.stats();
		this.baseline = { stored: at.storedBytes ?? 0, rows: at.capsuleRows ?? 0 };
	}

	/** the slot a page is written to: never the one that holds its committed copy */
	private targetSlot(page: number): 0 | 1 {
		const known = this.pending.get(page);
		if (known === 0 || known === 1) return known;
		return (this.committed[page] ?? ABSENT) === 1 ? 1 : 0;
	}

	/** Stages a page in its free slot; the capsule store takes the bytes now, so the caller may reuse them. */
	write(page: number, bytes: Uint8Array) {
		if (this.options.storeZeroPages !== true && isZeroPage(bytes))
			this.pending.set(page, 'zero');
		else {
			const slot = this.targetSlot(page);
			this.space.write(2 * page + slot, bytes);
			this.pending.set(page, slot);
			this.encodes++;
		}
		this.written.add(page);
		this.writes++;
		this.bytesRaw += PAGE;
		this.onWrite?.(this.writes);
		if (this.writes % NOTE_EVERY === 0) {
			this.sample();
			this.onPagesWritten?.(this.writes);
		}
	}

	/** Reads the page this slice wrote, else its committed copy; throws for a page never written. */
	read(page: number, into: Uint8Array) {
		if (!this.fetch(page, this.pending.get(page), into))
			throw new Error(`folio.pager: no stored page ${page}`);
	}

	/** Reads a page as of the committed epoch; false for a page never written. */
	readAt(epoch: number, page: number, into: Uint8Array): boolean {
		// a kept session restored from an older root; the root's page digests catch a changed page
		if (epoch > this.options.committedEpoch || epoch < this.oldestEpoch)
			throw new RangeError('invalid epoch');
		return this.fetch(page, undefined, into);
	}

	private fetch(page: number, pending: 0 | 1 | 'zero' | undefined, into: Uint8Array): boolean {
		let slot: 0 | 1;
		if (pending === undefined) {
			const state = this.committed[page] ?? ABSENT;
			if (state === ABSENT) return false;
			if (state === ZERO) {
				into.fill(0);
				return true;
			}
			slot = (state - 1) as 0 | 1;
		} else if (pending === 'zero') {
			into.fill(0);
			return true;
		} else slot = pending;
		this.rowsRead++;
		this.decodes++;
		into.set(this.space.read(2 * page + slot));
		this.onDecode?.(this.decodes);
		return true;
	}

	/** Writes the open capsule now, or at the commit of the transaction the cut runs in. */
	flush() {
		this.host.flush();
		// inside a transaction the runtime writes the capsule when it commits, with the root; outside one,
		// a flush that did nothing would let the root name pages that are not stored
		if (this.host.inTransaction?.() === false) {
			const left = this.host.stats().openBytes ?? 0;
			if (left !== 0) throw new Error(`space store: ${left} bytes still open after flush`);
		}
		this.sample();
	}

	/** Forgets this slice's slots without touching the space. */
	discard() {
		this.pending.clear();
	}

	/** distinct pages written this slice, against `pagesWritten` for the thrash ratio */
	get distinctWritten() {
		return this.written.size;
	}

	/** pages written this slice */
	get pagesWritten() {
		return this.writes;
	}

	/** the capsule store holds the bytes it was given, so nothing waits in a pool of ours */
	get pendingPages() {
		return 0;
	}

	/** zero: `bytesStored` already counts the open capsule the cut will write */
	get pendingBytes() {
		return 0;
	}

	/** bytes held in the open capsule, the nearest thing to a pool */
	get storedBytes() {
		return this.open;
	}

	/** whether pages are stored through a codec, so raw page counts overstate the bytes */
	get compressing() {
		return true;
	}

	/** no pool, so nothing to split */
	poolSplit() {
		return { dirtyPages: 0, dirtyBytes: 0, cleanPages: 0, cleanBytes: 0 };
	}

	private sample() {
		const at = this.host.stats();
		this.open = at.openBytes ?? 0;
		this.bytesStored = Math.max(0, (at.storedBytes ?? 0) - this.baseline.stored) + this.open;
		this.rowsWritten = Math.max(0, (at.capsuleRows ?? 0) - this.baseline.rows);
		this.peakBytes = Math.max(this.peakBytes, this.open);
		const budget = this.options.rowBudget;
		if (budget !== undefined && this.rowsWritten >= budget)
			throw new SpillBudgetSpent(this.rowsWritten);
	}
}
