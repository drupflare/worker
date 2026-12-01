import {
	createPageCodec,
	decodeDerived,
	encodeDerived,
	isZeroPage,
	type PageCodec
} from '@gmitch215/folio/derived';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { PageStore } from './pager';

/** where blocks go when the pool is full; the answer to both calls must be synchronous */
export interface BlockSpill {
	/** the block spilled for a page, or undefined when none was */
	get(page: number): Uint8Array | undefined;
	/** stores a block under its page, replacing an older one */
	put(page: number, block: Uint8Array): void;
}

/** what a tiered store is built with */
export interface TieredOptions {
	/** bytes of encoded blocks kept in the isolate before the oldest spill */
	poolBytes: number;
	/** the instantiate image of linear memory, for the module predictor */
	module?: Uint8Array;
	/** zstd level of the block form, default 1 */
	zstdLevel?: number;
	/** try the per-page members and the xor form too, at about ten times the encode cost */
	search?: boolean;
	/** the page codec; default the platform-compiled folio codec */
	codec?: PageCodec;
}

interface Held {
	block: Uint8Array;
	dirty: boolean;
}

/**
 * Evicted pages of a paged module in two tiers: derived blocks in memory up to `poolBytes`, then the
 * spill (SQLite rows in a Durable Object). Capacity is the logical heap, the memory used is the
 * pool, and a page costs a spill row only after it ages out of the pool.
 */
export class TieredPageStore implements PageStore {
	peakBytes = 0;
	spillWrites = 0;
	spillReads = 0;
	poolHits = 0;
	private pool = new Map<number, Held>();
	private bytes = 0;
	private codec: PageCodec;
	private spill: BlockSpill;
	private options: TieredOptions;
	constructor(spill: BlockSpill, options: TieredOptions) {
		this.spill = spill;
		this.options = options;
		this.codec = options.codec ?? createPageCodec(FOLIO_CODEC);
	}
	/** bytes held in the isolate; blocks in the spill are not counted */
	get storedBytes() {
		return this.bytes;
	}
	/** pages whose block is in the pool now */
	get pooledPages() {
		return this.pool.size;
	}
	/** copies the page into `into`, from the pool or else the spill; throws when neither has it */
	read(page: number, into: Uint8Array) {
		let held = this.pool.get(page);
		if (held) {
			this.poolHits++;
			this.pool.delete(page);
			this.pool.set(page, held);
		} else {
			const block = this.spill.get(page);
			if (!block) throw new Error(`folio.pager: no stored page ${page}`);
			this.spillReads++;
			held = { block, dirty: false };
			this.admit(page, held);
		}
		// a 4 KiB page is one codec frame; a 64 KiB page is a derived block
		if (into.length === 4096) this.codec.decode(held.block, into, { index: page });
		else
			decodeDerived(
				this.codec,
				held.block,
				{ index: page, module: this.options.module },
				into
			);
	}
	write(page: number, bytes: Uint8Array) {
		const block =
			bytes.length === 4096
				? this.codec.encode(bytes, { index: page })
				: this.options.search
					? this.searched(page, bytes)
					: this.fast(bytes);
		const old = this.pool.get(page);
		if (old) {
			this.bytes -= old.block.length;
			this.pool.delete(page);
		}
		this.admit(page, { block, dirty: true });
	}
	private searched(page: number, bytes: Uint8Array) {
		return encodeDerived(this.codec, bytes, {
			index: page,
			module: this.options.module,
			zstdLevel: this.options.zstdLevel ?? 6
		});
	}
	// zero is one byte, otherwise one zstd call; raw when zstd does not shrink the page
	private fast(bytes: Uint8Array) {
		if (isZeroPage(bytes)) return Uint8Array.of(2);
		const z = this.codec.encodeBlock(bytes, this.options.zstdLevel ?? 1);
		if (z.length >= bytes.length) {
			const raw = new Uint8Array(bytes.length + 1);
			raw[0] = 3;
			raw.set(bytes, 1);
			return raw;
		}
		const out = new Uint8Array(z.length + 1);
		out[0] = 4;
		out.set(z, 1);
		return out;
	}
	private admit(page: number, held: Held) {
		this.pool.set(page, held);
		this.bytes += held.block.length;
		this.peakBytes = Math.max(this.peakBytes, this.bytes);
		while (this.bytes > this.options.poolBytes && this.pool.size > 0) {
			const [oldest, entry] = this.pool.entries().next().value!;
			this.pool.delete(oldest);
			this.bytes -= entry.block.length;
			if (entry.dirty) {
				this.spill.put(oldest, entry.block);
				this.spillWrites++;
			}
		}
	}
}

/** a Durable Object's `ctx.storage.sql`, or `node:sqlite`, as the spill */
export interface SqlLike {
	exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export class SqlBlockSpill implements BlockSpill {
	rows = 0;
	private seen = new Set<number>();
	private sql: SqlLike;
	private table: string;
	constructor(sql: SqlLike, table = 'folio_pager_blocks') {
		this.sql = sql;
		this.table = table;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${table} (page INTEGER PRIMARY KEY, value BLOB NOT NULL)`
		);
		sql.exec(`DELETE FROM ${table}`);
	}
	get(page: number) {
		const row = this.sql
			.exec(`SELECT value FROM ${this.table} WHERE page = ?`, page)
			.toArray()[0];
		const value = row?.['value'];
		if (value instanceof ArrayBuffer) return new Uint8Array(value);
		return value instanceof Uint8Array ? value : undefined;
	}
	put(page: number, block: Uint8Array) {
		this.sql.exec(
			`INSERT OR REPLACE INTO ${this.table} (page, value) VALUES (?, ?)`,
			page,
			block
		);
		if (!this.seen.has(page)) {
			this.seen.add(page);
			this.rows++;
		}
	}
}
