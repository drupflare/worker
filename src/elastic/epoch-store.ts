import { isZeroPage } from '@gmitch215/folio/derived';
import { createHash } from 'node:crypto';
import { SpillBudgetSpent } from './packed-store';
import type { PageCodec } from './page-codec';
import type { PageStore } from './pager';
import type { SqlLike } from './tiered-store';

export const GROUP = 8;
const PAGE = 65_536;
const DIGEST = 32;

/** Epoch-versioned page rows for one paged operation, with a bounded pool in front of them. */
export class EpochPageStore implements PageStore {
	/** tells a root of this store from a space store's */
	readonly kind = 'epoch' as const;
	/** Called with the cumulative pages written after each row. */
	onPagesWritten?: (total: number) => void;
	/** N2: called once with the rows the first-use delete removed (G1's lazy delete) */
	onStaleDelete?: (rows: number) => void;
	private written = new Set<number>();
	private dirty = new Map<number, Uint8Array>();
	private clean = new Map<number, Uint8Array>();
	private bytes = 0;
	private epoch: number;
	private rows = 0;
	private pages = 0;
	private peak = 0;

	constructor(
		private readonly sql: SqlLike,
		private readonly op: string,
		private readonly options: {
			poolBytes: number;
			committedEpoch: number;
			rowBudget?: number;
			/** C3: encodes a page for its row and decodes it back; absent stores raw pages */
			codec?: PageCodec;
		}
	) {
		const { poolBytes, committedEpoch, rowBudget } = options;
		if (
			!isCount(poolBytes) ||
			!isCount(committedEpoch) ||
			(rowBudget !== undefined && !isCount(rowBudget))
		)
			throw new RangeError('invalid page store limits');
		this.epoch = committedEpoch + 1;
		this.committedEpoch = committedEpoch;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS cfw_pg_epoch (op TEXT NOT NULL, grp INTEGER NOT NULL, epoch INTEGER NOT NULL, mask INTEGER NOT NULL, ${Array.from({ length: GROUP }, (_, k) => `p${k} BLOB`).join(', ')}, PRIMARY KEY (op, grp, epoch))`
		);
	}

	/** The rows a lost attempt left above the committed epoch, deleted on first use; see {@link prepare} */
	staleRowsDeleted = 0;
	private committedEpoch: number;
	private prepared = false;
	/** P2: the epoch each page was last written at, seeded from the root; 0 means use the scan */
	private last: Uint32Array = new Uint32Array(0);

	/**
	 * G1 (follow-up 7): the delete of a lost attempt's rows used to run in the constructor, at
	 * `paged-start`, and the output gate then held the cartridge mount's fetches until it committed.
	 * It now runs on the store's first read or write, after the mount and the probe.
	 */
	private prepare() {
		if (this.prepared) return;
		this.prepared = true;
		const cursor = this.sql.exec(
			'DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch > ?',
			this.op,
			this.committedEpoch
		) as { rowsWritten?: number; toArray?: () => unknown[] };
		// the count is exact only once the cursor is consumed
		cursor.toArray?.();
		this.staleRowsDeleted = cursor.rowsWritten ?? 0;
		this.onStaleDelete?.(this.staleRowsDeleted);
	}

	/** P2: seeds the last-write index from a root's `last` field (little-endian u32 per page) */
	seedLast(encoded: string | undefined) {
		if (!encoded) return;
		const bytes = Uint8Array.from(Buffer.from(encoded, 'base64'));
		const seeded = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
		// merged, never replaced: `latest()` is read again at the cut, after this slice's own evictions
		// have moved pages past the root, and replacing would publish their old epochs
		if (seeded.length > this.last.length) {
			const grown = new Uint32Array(seeded.length);
			grown.set(this.last);
			this.last = grown;
		}
		for (let page = 0; page < seeded.length; page++) {
			const epoch = seeded[page] ?? 0;
			if (epoch > (this.last[page] ?? 0)) this.last[page] = epoch;
		}
	}

	/** P2: the index for the first `pages` pages, for the root this cut publishes */
	encodeLast(pages: number): string {
		const out = new Uint32Array(pages);
		out.set(this.last.subarray(0, Math.min(pages, this.last.length)));
		return Buffer.from(out.buffer).toString('base64');
	}

	private noteWritten(page: number) {
		if (page >= this.last.length) {
			const grown = new Uint32Array(Math.max(page + 1, this.last.length * 2, 1024));
			grown.set(this.last);
			this.last = grown;
		}
		this.last[page] = this.epoch;
	}

	/** Bytes buffered in the pool, dirty and clean together. */
	get storedBytes() {
		return this.bytes;
	}

	/** Moves the store past a cut it wrote itself; `committed` must be the epoch that cut wrote. */
	advance(committed: number) {
		if (committed !== this.epoch) throw new RangeError('advance past an unwritten epoch');
		this.committedEpoch = committed;
		this.epoch = committed + 1;
	}

	/** The epoch this store writes: committedEpoch + 1. */
	get pendingEpoch() {
		return this.epoch;
	}

	/** Pages flushed to rows since construction. */
	get pagesWritten() {
		return this.pages;
	}

	/** Group rows written since construction. */
	/** N3: distinct pages flushed since construction, against `pagesWritten` for the thrash ratio */
	get distinctWritten() {
		return this.written.size;
	}

	/**
	 * N15: bytes the rows hold after the codec, for the per-commit budget. A page flushed again in the
	 * same epoch replaces its earlier copy in the row, so the commit holds the latest copy only and
	 * that is what counts (a slice that thrashes its frames was counted up to 3.7x its commit).
	 */
	bytesStored = 0;
	/** N15: the raw page bytes those rows stand for, one page once however often it was flushed */
	bytesRaw = 0;
	/** the stored size of each page's latest flushed copy in this epoch */
	private storedOf = new Map<number, number>();
	/** N18: row reads by the restore and by faults, one per `readRow` */
	rowsRead = 0;
	/** pages handed to `write`, the evictions the pool absorbed or spilled */
	writes = 0;
	/** writes dropped because the store already held the same bytes for that page */
	deduped = 0;
	/** the content digests the store holds, 32 bytes a page, valid where `digested` is 1 */
	private digests = new Uint8Array(0);
	private digested = new Uint8Array(0);
	/** pages passed through the codec's `encode`, at pool entry */
	encodes = 0;
	/** pages passed through the codec's `decode`, from the pool or from a row */
	decodes = 0;
	/** groups the pool moved to rows because it was over budget */
	spills = 0;
	/** called after every `write`, for a sampled trace */
	onWrite?: (writes: number) => void;
	/** called after every codec decode with the running count, so a slice can bound its page-ins */
	onDecode?: (decodes: number) => void;

	/** pages and bytes in each pool, for the trace */
	poolSplit() {
		let dirtyBytes = 0;
		for (const entry of this.dirty.values()) dirtyBytes += entry.length;
		return {
			dirtyPages: this.dirty.size,
			dirtyBytes,
			cleanPages: this.clean.size,
			cleanBytes: this.bytes - dirtyBytes
		};
	}

	/** N15: whether pages are stored through a codec, so raw page counts overstate the bytes */
	get compressing() {
		return this.options.codec !== undefined;
	}

	private decodeInto(value: unknown, into: Uint8Array) {
		const stored = value instanceof ArrayBuffer ? new Uint8Array(value) : (value as Uint8Array);
		if (this.options.codec) {
			this.decodes++;
			this.options.codec.decode(stored, into);
			this.onDecode?.(this.decodes);
		} else into.set(stored);
	}

	/**
	 * G22: with the codec on, the pool holds stored forms, so a 32 MiB pool holds about 1,400 pages at run
	 * J's ratio instead of 512 raw ones. A page evicted again while pooled replaces its entry and never
	 * reaches SQL, which is what a poll-free span that thrashes the frames needs.
	 */
	private get pooled(): boolean {
		return this.options.codec !== undefined;
	}

	private pool(bytes: Uint8Array): Uint8Array {
		if (!this.pooled) return bytes.slice();
		if (isZeroPage(bytes)) return new Uint8Array(0);
		this.encodes++;
		return this.options.codec!.encode(bytes).slice();
	}

	private unpool(entry: Uint8Array, into: Uint8Array) {
		if (!this.pooled) into.set(entry);
		else if (entry.length === 0) into.fill(0);
		else {
			this.decodes++;
			this.options.codec!.decode(entry, into);
			this.onDecode?.(this.decodes);
		}
	}

	/** G22: pages waiting in the dirty pool */
	get pendingPages(): number {
		return this.dirty.size;
	}

	/** N15 with G22: stored bytes waiting in the dirty pool, which the cut will write */
	get pendingBytes(): number {
		let n = 0;
		for (const entry of this.dirty.values()) n += entry.length;
		return n;
	}

	get rowsWritten() {
		return this.rows;
	}

	/** The most bytes the pool held at once. */
	get peakBytes() {
		return this.peak;
	}

	/** Reads a page from the dirty pool, the clean pool, or else its row at the pending epoch. */
	read(page: number, into: Uint8Array) {
		this.prepare();
		const dirty = this.dirty.get(page);
		if (dirty) {
			this.unpool(dirty, into);
			return;
		}
		const clean = this.clean.get(page);
		if (clean) {
			this.clean.delete(page);
			this.clean.set(page, clean);
			this.unpool(clean, into);
			return;
		}
		if (!this.readRow(this.epoch, page, into))
			throw new Error(`folio.pager: no stored page ${page}`);
	}

	/** Reads a page as of a published epoch; false when no row at or before it holds the page. */
	readAt(epoch: number, page: number, into: Uint8Array): boolean {
		if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError('invalid epoch');
		this.prepare();
		return this.readRow(epoch, page, into);
	}

	/** Buffers a copy of a page, moving groups into rows while the pool is over budget. */
	write(page: number, bytes: Uint8Array) {
		this.prepare();
		const sum = createHash('sha256').update(bytes).digest();
		if (this.digestMatches(page, sum)) {
			this.deduped++;
			this.writes++;
			this.onWrite?.(this.writes);
			return;
		}
		this.setDigest(page, sum);
		const clean = this.clean.get(page);
		if (clean) {
			this.clean.delete(page);
			this.bytes -= clean.length;
		}
		const dirty = this.dirty.get(page);
		if (dirty) this.bytes -= dirty.length;
		const entry = this.pool(bytes);
		this.dirty.set(page, entry);
		this.bytes += entry.length;
		this.peak = Math.max(this.peak, this.bytes);
		this.trim();
		this.writes++;
		this.onWrite?.(this.writes);
	}

	/** Writes every dirty group into its row at the pending epoch, oldest first. */
	flush() {
		while (this.dirty.size)
			this.flushGroup(Math.floor(this.dirty.keys().next().value! / GROUP));
	}

	/** Drops both pools without writing. */
	discard() {
		this.dirty.clear();
		this.clean.clear();
		this.bytes = 0;
		this.digested.fill(0);
	}

	/** Seeds the page digests of the committed root, so a write of unchanged bytes is dropped. */
	seedDigests(hashes: Uint8Array) {
		const pages = Math.floor(hashes.length / DIGEST);
		this.digests = hashes.slice(0, pages * DIGEST);
		this.digested = new Uint8Array(pages).fill(1);
	}

	private digestMatches(page: number, sum: Uint8Array): boolean {
		if (!this.digested[page]) return false;
		const at = page * DIGEST;
		for (let i = 0; i < DIGEST; i++) if (this.digests[at + i] !== sum[i]) return false;
		return true;
	}

	private setDigest(page: number, sum: Uint8Array) {
		if (page >= this.digested.length) {
			const pages = Math.max(page + 1, this.digested.length * 2, 1024);
			const digests = new Uint8Array(pages * DIGEST);
			digests.set(this.digests);
			const digested = new Uint8Array(pages);
			digested.set(this.digested);
			this.digests = digests;
			this.digested = digested;
		}
		this.digests.set(sum, page * DIGEST);
		this.digested[page] = 1;
	}

	private readRow(epoch: number, page: number, into: Uint8Array): boolean {
		this.rowsRead++;
		const bit = page % GROUP;
		// P2: a point read at the page's last write when the index knows it, so the read is one row at any
		// epoch; a page written above `epoch` (this slice's own writes) falls back to the scan
		const known = this.last[page] ?? 0;
		if (known > 0 && known <= epoch) {
			const hit = this.sql
				.exec(
					`SELECT p${bit} AS b FROM cfw_pg_epoch WHERE op = ? AND grp = ? AND epoch = ?`,
					this.op,
					Math.floor(page / GROUP),
					known
				)
				.toArray()[0];
			if (hit) {
				const value = hit['b'];
				if (value === null) into.fill(0);
				else this.decodeInto(value, into);
				return true;
			}
		}
		const row = this.sql
			.exec(
				`SELECT p${bit} AS b FROM cfw_pg_epoch WHERE op = ? AND grp = ? AND epoch <= ? AND (mask & ?) != 0 ORDER BY epoch DESC LIMIT 1`,
				this.op,
				Math.floor(page / GROUP),
				epoch,
				1 << bit
			)
			.toArray()[0];
		if (!row) return false;
		const value = row['b'];
		if (value === null) into.fill(0);
		else this.decodeInto(value, into);
		return true;
	}

	private trim() {
		while (this.bytes > this.options.poolBytes) {
			const oldest = this.clean.keys().next();
			if (!oldest.done) {
				this.bytes -= this.clean.get(oldest.value)!.length;
				this.clean.delete(oldest.value);
				continue;
			}
			if (!this.dirty.size) break;
			this.spills++;
			this.flushGroup(Math.floor(this.dirty.keys().next().value! / GROUP));
		}
	}

	private flushGroup(grp: number) {
		if (this.options.rowBudget !== undefined && this.rows >= this.options.rowBudget)
			throw new SpillBudgetSpent(this.rows);
		const pages: number[] = [];
		let mask = 0;
		const cols: string[] = [];
		const values: (Uint8Array | null)[] = [];
		for (let k = 0; k < GROUP; k++) {
			const bytes = this.dirty.get(grp * GROUP + k);
			if (!bytes) continue;
			pages.push(k);
			mask |= 1 << k;
			cols.push(`p${k}`);
			// with a codec the pool entry is already the stored form, empty for a zero page
			const stored = (this.pooled ? bytes.length === 0 : isZeroPage(bytes)) ? null : bytes;
			values.push(stored);
			const page = grp * GROUP + k;
			const before = this.storedOf.get(page);
			const size = stored?.byteLength ?? 0;
			this.bytesStored += size - (before ?? 0);
			if (before === undefined) this.bytesRaw += PAGE;
			this.storedOf.set(page, size);
		}
		const marks = cols.map(() => '?').join(', ');
		const update = cols.map((c) => `, ${c} = excluded.${c}`).join('');
		this.sql.exec(
			`INSERT INTO cfw_pg_epoch (op, grp, epoch, mask, ${cols.join(', ')}) VALUES (?, ?, ?, ?, ${marks}) ON CONFLICT (op, grp, epoch) DO UPDATE SET mask = mask | excluded.mask${update}`,
			this.op,
			grp,
			this.epoch,
			mask,
			...values
		);
		this.rows++;
		this.pages += pages.length;
		for (const k of pages) {
			const page = grp * GROUP + k;
			this.clean.set(page, this.dirty.get(page)!);
			this.dirty.delete(page);
			this.noteWritten(page);
			this.written.add(page);
		}
		this.onPagesWritten?.(this.pages);
	}
}

function isCount(n: number) {
	return Number.isSafeInteger(n) && n >= 0;
}
