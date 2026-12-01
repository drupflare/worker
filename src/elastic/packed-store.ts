import { isZeroPage } from '@gmitch215/folio/derived';
import type { PageStore } from './pager';
import type { SqlLike } from './tiered-store';

/** pages per row; a row holds one address-aligned group of this many pages */
export const GROUP_PAGES = 8;

/** the table the packed store writes, one row per (operation, group) */
export const PACKED_TABLE = 'cfw_pg';

const COLUMNS = Array.from({ length: GROUP_PAGES }, (_, k) => `p${k}`);

/** thrown when a slice has written its row budget; the slice rolls back */
export class SpillBudgetSpent extends Error {
	readonly abortsSlice = true;

	constructor(readonly rows: number) {
		super(`ELASTIC_SPILL_ROWS: ${rows} spill rows written`);
	}
}

/** what a packed store is built with */
export interface PackedOptions {
	/** bytes of pages held in the isolate: dirty pages and clean ones */
	poolBytes: number;
	/** rows this store may write before it throws {@link SpillBudgetSpent} */
	rowBudget?: number;
	/** the epoch column of every row written */
	epoch?: number;
}

/**
 * Evicted pages of a paged module, packed eight to a row of the object's SQLite. A fault selects
 * the one column its page sits in; a sequential fault reads the whole group and keeps the other
 * pages in the pool. Dirty pages wait in the pool until it is full, then the group with the most
 * dirty pages is written as one row. Clean pages leave oldest first.
 */
export class PackedPageStore implements PageStore {
	/** rows written: one per group flushed */
	spillWrites = 0;
	/** dirty pages written, summed over the rows */
	flushedPages = 0;
	/** rows read: one per fault or sequential group read */
	spillReads = 0;
	poolHits = 0;
	/** clean pages taken from a row into the pool by a sequential read */
	prefetched = 0;
	peakBytes = 0;
	private dirty = new Map<number, Uint8Array>();
	private clean = new Map<number, Uint8Array>();
	private groupDirty = new Map<number, number>();
	// buckets[c] holds the groups with c dirty pages; a group has at most GROUP_PAGES
	private buckets: Set<number>[] = Array.from(
		{ length: GROUP_PAGES + 1 },
		() => new Set<number>()
	);
	private bytes = 0;
	private last = -2;
	private sql: SqlLike;
	private op: string;
	private options: PackedOptions;
	constructor(sql: SqlLike, op: string, options: PackedOptions) {
		this.sql = sql;
		this.op = op;
		this.options = options;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${PACKED_TABLE} (op TEXT NOT NULL, grp INTEGER NOT NULL, epoch INTEGER NOT NULL, ${COLUMNS.map((c) => `${c} BLOB`).join(', ')}, PRIMARY KEY (op, grp))`
		);
	}
	/** bytes held in the isolate now */
	get storedBytes() {
		return this.bytes;
	}
	/** drops this operation's rows and the pool; a new session starts empty */
	clear() {
		this.sql.exec(`DELETE FROM ${PACKED_TABLE} WHERE op = ?`, this.op);
		this.dirty.clear();
		this.clean.clear();
		this.groupDirty.clear();
		for (const b of this.buckets) b.clear();
		this.bytes = 0;
	}
	/** copies the page into `into`, from the pool or else its row; throws when neither has it */
	read(page: number, into: Uint8Array) {
		const sequential = page === this.last + 1;
		this.last = page;
		const d = this.dirty.get(page);
		if (d) {
			this.poolHits++;
			into.set(d);
			return;
		}
		const c = this.clean.get(page);
		if (c) {
			this.poolHits++;
			this.clean.delete(page);
			this.clean.set(page, c);
			into.set(c);
			return;
		}
		if (sequential) this.readGroup(page, into);
		else this.readColumn(page, into);
	}
	write(page: number, bytes: Uint8Array) {
		const c = this.clean.get(page);
		if (c) {
			this.clean.delete(page);
			this.bytes -= c.length;
		}
		const d = this.dirty.get(page);
		if (d) this.bytes -= d.length;
		else this.markDirty(page);
		this.dirty.set(page, bytes.slice());
		this.bytes += bytes.length;
		this.peakBytes = Math.max(this.peakBytes, this.bytes);
		this.trim();
	}
	// one column of the page's row; a NULL column is a page that was zero when it was written
	private readColumn(page: number, into: Uint8Array) {
		const grp = Math.floor(page / GROUP_PAGES);
		const row = this.sql
			.exec(
				`SELECT p${page % GROUP_PAGES} AS b FROM ${PACKED_TABLE} WHERE op = ? AND grp = ?`,
				this.op,
				grp
			)
			.toArray()[0];
		this.spillReads++;
		if (!row) throw new Error(`folio.pager: no stored page ${page}`);
		if (row['b'] === null) into.fill(0);
		else into.set(bytesOf(row['b']));
	}
	// the whole group in one read; the other pages it holds go into the pool while it has room
	private readGroup(page: number, into: Uint8Array) {
		const grp = Math.floor(page / GROUP_PAGES);
		const row = this.sql
			.exec(
				`SELECT ${COLUMNS.join(', ')} FROM ${PACKED_TABLE} WHERE op = ? AND grp = ?`,
				this.op,
				grp
			)
			.toArray()[0];
		this.spillReads++;
		if (!row) throw new Error(`folio.pager: no stored page ${page}`);
		for (let k = 0; k < GROUP_PAGES; k++) {
			const p = grp * GROUP_PAGES + k;
			const value = row[COLUMNS[k]!];
			if (p === page) {
				if (value === null) into.fill(0);
				else into.set(bytesOf(value));
				continue;
			}
			if (value === null || this.dirty.has(p) || this.clean.has(p)) continue;
			const stored = bytesOf(value);
			if (this.bytes + stored.length > this.options.poolBytes) continue;
			this.clean.set(p, stored);
			this.bytes += stored.length;
			this.prefetched++;
		}
		this.peakBytes = Math.max(this.peakBytes, this.bytes);
	}
	// the group with the most dirty pages goes first, and one upsert writes all of its dirty pages
	private flushGroup(grp: number) {
		const cols: (Uint8Array | null)[] = Array.from({ length: GROUP_PAGES }, () => null);
		const set: number[] = [];
		for (let k = 0; k < GROUP_PAGES; k++) {
			const d = this.dirty.get(grp * GROUP_PAGES + k);
			if (!d) continue;
			cols[k] = isZeroPage(d) ? null : d;
			set.push(k);
		}
		const budget = this.options.rowBudget;
		if (budget !== undefined && this.spillWrites >= budget)
			throw new SpillBudgetSpent(this.spillWrites);
		sealRow(this.op, grp, cols);
		const update = set.map((k) => `${COLUMNS[k]} = excluded.${COLUMNS[k]}`).join(', ');
		this.sql.exec(
			`INSERT INTO ${PACKED_TABLE} (op, grp, epoch, ${COLUMNS.join(', ')}) VALUES (?, ?, ?, ${COLUMNS.map(() => '?').join(', ')}) ON CONFLICT (op, grp) DO UPDATE SET epoch = excluded.epoch, ${update}`,
			this.op,
			grp,
			this.options.epoch ?? 0,
			...cols
		);
		this.spillWrites++;
		this.flushedPages += set.length;
		// the bytes move from the dirty map to the clean one, so the pool's total does not change
		for (const k of set) {
			const p = grp * GROUP_PAGES + k;
			this.clean.set(p, this.dirty.get(p)!);
			this.dirty.delete(p);
		}
		this.unmarkGroup(grp);
	}
	// the group with the most dirty pages, or undefined when none is dirty
	private victimGroup(): number | undefined {
		for (let c = GROUP_PAGES; c >= 1; c--) {
			const groups = this.buckets[c]!;
			if (groups.size > 0) return groups.values().next().value;
		}
		return undefined;
	}
	// clean pages leave oldest first; the pool is over budget only while dirty pages must be written
	private trim() {
		while (this.bytes > this.options.poolBytes) {
			const oldest = this.clean.keys().next();
			if (!oldest.done) {
				const c = this.clean.get(oldest.value)!;
				this.clean.delete(oldest.value);
				this.bytes -= c.length;
				continue;
			}
			const grp = this.victimGroup();
			if (grp === undefined) break;
			this.flushGroup(grp);
		}
	}
	private markDirty(page: number) {
		const grp = Math.floor(page / GROUP_PAGES);
		const count = this.groupDirty.get(grp) ?? 0;
		if (count > 0) this.buckets[count]!.delete(grp);
		this.groupDirty.set(grp, count + 1);
		this.buckets[count + 1]!.add(grp);
	}
	private unmarkGroup(grp: number) {
		const count = this.groupDirty.get(grp);
		if (count === undefined) return;
		this.buckets[count]!.delete(grp);
		this.groupDirty.delete(grp);
	}
}

// the MAC seam: the per-object MAC from src/do/secrets.ts is computed over a row here; no MAC column yet
function sealRow(_op: string, _grp: number, _cols: (Uint8Array | null)[]) {}

// a SQL result owns its buffer, so the page is a view over it and needs no copy
function bytesOf(value: unknown): Uint8Array {
	return value instanceof ArrayBuffer ? new Uint8Array(value) : (value as Uint8Array);
}
