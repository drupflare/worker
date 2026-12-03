import { isZeroPage } from '@gmitch215/folio/derived';
import { SpillBudgetSpent } from './packed-store';
import type { PageStore } from './pager';
import type { SqlLike } from './tiered-store';

const GROUP = 8;

/** Epoch-versioned page rows for one paged operation, with a bounded pool in front of them. */
export class EpochPageStore implements PageStore {
	/** Called with the cumulative pages written after each row. */
	onPagesWritten?: (total: number) => void;
	private dirty = new Map<number, Uint8Array>();
	private clean = new Map<number, Uint8Array>();
	private bytes = 0;
	private readonly epoch: number;
	private rows = 0;
	private pages = 0;
	private peak = 0;

	constructor(
		private readonly sql: SqlLike,
		private readonly op: string,
		private readonly options: { poolBytes: number; committedEpoch: number; rowBudget?: number }
	) {
		const { poolBytes, committedEpoch, rowBudget } = options;
		if (
			!isCount(poolBytes) ||
			!isCount(committedEpoch) ||
			(rowBudget !== undefined && !isCount(rowBudget))
		)
			throw new RangeError('invalid page store limits');
		this.epoch = committedEpoch + 1;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS cfw_pg_epoch (op TEXT NOT NULL, grp INTEGER NOT NULL, epoch INTEGER NOT NULL, mask INTEGER NOT NULL, ${Array.from({ length: GROUP }, (_, k) => `p${k} BLOB`).join(', ')}, PRIMARY KEY (op, grp, epoch))`
		);
		sql.exec('DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch > ?', op, committedEpoch);
	}

	/** Bytes buffered in the pool, dirty and clean together. */
	get storedBytes() {
		return this.bytes;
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
	get rowsWritten() {
		return this.rows;
	}

	/** The most bytes the pool held at once. */
	get peakBytes() {
		return this.peak;
	}

	/** Reads a page from the dirty pool, the clean pool, or else its row at the pending epoch. */
	read(page: number, into: Uint8Array) {
		const dirty = this.dirty.get(page);
		if (dirty) {
			into.set(dirty);
			return;
		}
		const clean = this.clean.get(page);
		if (clean) {
			this.clean.delete(page);
			this.clean.set(page, clean);
			into.set(clean);
			return;
		}
		if (!this.readRow(this.epoch, page, into))
			throw new Error(`folio.pager: no stored page ${page}`);
	}

	/** Reads a page as of a published epoch; false when no row at or before it holds the page. */
	readAt(epoch: number, page: number, into: Uint8Array): boolean {
		if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError('invalid epoch');
		return this.readRow(epoch, page, into);
	}

	/** Buffers a copy of a page, moving groups into rows while the pool is over budget. */
	write(page: number, bytes: Uint8Array) {
		const clean = this.clean.get(page);
		if (clean) {
			this.clean.delete(page);
			this.bytes -= clean.length;
		}
		const dirty = this.dirty.get(page);
		if (dirty) this.bytes -= dirty.length;
		this.dirty.set(page, bytes.slice());
		this.bytes += bytes.length;
		this.peak = Math.max(this.peak, this.bytes);
		this.trim();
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
	}

	private readRow(epoch: number, page: number, into: Uint8Array): boolean {
		const bit = page % GROUP;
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
		else into.set(value instanceof ArrayBuffer ? new Uint8Array(value) : (value as Uint8Array));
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
			values.push(isZeroPage(bytes) ? null : bytes);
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
		}
		this.onPagesWritten?.(this.pages);
	}
}

function isCount(n: number) {
	return Number.isSafeInteger(n) && n >= 0;
}
