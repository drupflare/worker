import type { PageSource } from '@gmitch215/folio/continuation';
import { crc32 } from 'node:zlib';
import { MISS_ENTRY, PAGE_SHIFT, TranslationMiss } from './translation-host';

const PAGE = 1 << PAGE_SHIFT;
const WASM_PAGE = 65536;

export interface Layout {
	/** log2 of the translation page, default 16; every page number below is in this unit */
	pageShift?: number;
	/** address bits the page table covers, default 32 - pageShift */
	tableBits?: number;
	/** byte address of the i32 table, 65,536 entries at 64 KiB pages */
	tableBase: number;
	/** byte address of the write table; set when the module was translated with `dirty` */
	writeTableBase?: number;
	/** logical pages that are their own frames and never move: [first, end) */
	identity: [number, number][];
	/** first logical page the pager manages */
	heapStart: number;
	/** physical pages that may hold frames: [first, end), the last end may be Infinity */
	frameRuns: [number, number][];
}

export interface PageStore {
	read(page: number, into: Uint8Array): void;
	write(page: number, bytes: Uint8Array): void;
	readonly storedBytes: number;
}

function framePages(layout: Layout, frames: number): number[] {
	const out: number[] = [];
	for (const [lo, hi] of layout.frameRuns)
		for (let p = lo; p < hi && out.length < frames; p++) out.push(p);
	if (out.length < frames)
		throw new RangeError(`folio.pager: the layout holds ${out.length} frames`);
	return out;
}

// wasm pages the memory needs; the layout's own units are translation pages
export function physicalPagesFor(layout: Layout, frames: number): number {
	const shift = layout.pageShift ?? PAGE_SHIFT;
	const size = 1 << shift;
	const tablePages = ((1 << (layout.tableBits ?? 32 - shift)) * 4) / size;
	const top = Math.max(
		0,
		...layout.identity.map((r) => r[1]),
		layout.tableBase / size + tablePages,
		layout.writeTableBase === undefined ? 0 : layout.writeTableBase / size + tablePages
	);
	const pages = Math.max(top, ...framePages(layout, frames).map((p) => p + 1));
	return Math.ceil((pages * size) / PAGE);
}

export interface PagerStats {
	slow: number;
	straddles: number;
	/** fills from the store */
	hard: number;
	/** fills with zeros, a page never written */
	zero: number;
	/** remaps of a resident frame the clock unmapped */
	soft: number;
	/** entries the clock hand cleared */
	unmaps: number;
	evictions: number;
	writebacks: number;
	cleanEvictions: number;
	pairMoves: number;
	hostFaults: number;
	/** calls of the store handler */
	wslow: number;
	/** clean frames that turned dirty */
	dirtyMarks: number;
	/** live views handed to the host, each counted as a write */
	viewDirty: number;
	fillMs: number;
	evictMs: number;
	crcMs: number;
}

export interface PagerOptions {
	memory: WebAssembly.Memory;
	layout: Layout;
	frames: number;
	store: PageStore;
	logicalBytes: number;
	/** with a write table: take a CRC when a page turns dirty and write it back only if it changed */
	verify?: boolean;
	/** where a page the store does not hold is read from before it reads as zeros */
	base?: PageSource;
}

// frames of a translated module in the module's own memory, with a CLOCK hand over them. A table
// hit is a plain load the pager never sees, so the hand clears an entry (the frame stays) and a
// later access takes one import call that sets it again.
export class Pager {
	readonly stats: PagerStats = {
		slow: 0,
		straddles: 0,
		hard: 0,
		zero: 0,
		soft: 0,
		unmaps: 0,
		evictions: 0,
		writebacks: 0,
		cleanEvictions: 0,
		pairMoves: 0,
		hostFaults: 0,
		wslow: 0,
		dirtyMarks: 0,
		viewDirty: 0,
		fillMs: 0,
		evictMs: 0,
		crcMs: 0
	};
	readonly memory: WebAssembly.Memory;
	readonly layout: Layout;
	readonly frames: number;
	logicalBytes: number;
	private store: PageStore;
	private verify: boolean;
	private buf: ArrayBufferLike | undefined;
	private table!: Int32Array;
	private wtable: Int32Array | undefined;
	private dirty: Uint8Array;
	private bytes!: Uint8Array;
	private fvs: (Uint8Array | undefined)[];
	private phys: number[];
	private frameAtPhys = new Map<number, number>();
	readonly pageShift: number;
	readonly pageBytes: number;
	private entries: number;
	private zeroCrc: number | undefined;
	private identity: Uint8Array;
	private frameOf: Int32Array;
	private stored: Uint8Array;
	private pageOf: Int32Array;
	private mapped: Uint8Array;
	private crc: Uint32Array;
	private free: number[] = [];
	private hand = 0;
	private keep = -1;
	private tmp: Uint8Array | undefined;
	private pairAt: number | undefined;
	private source: PageSource | undefined;
	private writtenMap: Uint8Array;

	constructor(options: PagerOptions) {
		this.pageShift = options.layout.pageShift ?? PAGE_SHIFT;
		this.pageBytes = 1 << this.pageShift;
		this.entries = 1 << (options.layout.tableBits ?? 32 - this.pageShift);
		this.identity = new Uint8Array(this.entries);
		this.frameOf = new Int32Array(this.entries).fill(-1);
		this.stored = new Uint8Array(this.entries);
		this.writtenMap = new Uint8Array(this.entries);
		this.source = options.base;
		this.memory = options.memory;
		this.layout = options.layout;
		this.frames = options.frames;
		this.store = options.store;
		this.verify = !!options.verify;
		this.logicalBytes = options.logicalBytes;
		this.phys = framePages(options.layout, options.frames);
		const need = physicalPagesFor(options.layout, options.frames);
		const have = options.memory.buffer.byteLength / WASM_PAGE;
		if (have < need) options.memory.grow(need - have);
		// the module sees the physical size as its memory size, so the heap reaches at least that far
		this.logicalBytes = Math.max(this.logicalBytes, options.memory.buffer.byteLength);
		this.pageOf = new Int32Array(options.frames).fill(-1);
		this.mapped = new Uint8Array(options.frames);
		this.crc = new Uint32Array(options.frames);
		this.dirty = new Uint8Array(options.frames);
		this.fvs = new Array(options.frames);
		for (let f = options.frames - 1; f >= 0; f--) this.free.push(f);
		this.phys.forEach((p, f) => this.frameAtPhys.set(p, f));
		for (const [lo, hi] of options.layout.identity) this.identity.fill(1, lo, hi);
		for (let f = 0; f + 1 < options.frames; f++)
			if (this.phys[f + 1] === this.phys[f]! + 1) {
				this.pairAt = this.phys[f];
				break;
			}
		this.sync();
		this.table.fill(MISS_ENTRY);
		this.wtable?.fill(MISS_ENTRY);
		for (let p = 0; p < this.entries; p++)
			if (this.identity[p]) {
				this.table[p] = 0;
				if (this.wtable) this.wtable[p] = 0;
			}
	}

	get counts() {
		return this.stats;
	}

	// the PagedGuest contract of src/memory/paged-continuation.ts

	// in 64 KiB pages whatever the translation page, without the page tables, which attach rebuilds
	get identityRanges(): [number, number][] {
		const d = PAGE_SHIFT - this.pageShift;
		const tableBytes = this.entries * 4;
		const holes = [this.layout.tableBase, this.layout.writeTableBase]
			.filter((base): base is number => base !== undefined)
			.map((base) => [base / WASM_PAGE, (base + tableBytes) / WASM_PAGE]);
		let ranges = this.layout.identity.map(
			([a, b]) => [a >> d, (b + (1 << d) - 1) >> d] as [number, number]
		);
		for (const [lo, hi] of holes)
			ranges = ranges.flatMap(([a, b]) => {
				if (hi! <= a || lo! >= b) return [[a, b] as [number, number]];
				const out: [number, number][] = [];
				if (a < lo!) out.push([a, lo!]);
				if (hi! < b) out.push([hi!, b]);
				return out;
			});
		return ranges;
	}

	// writes modified resident pages to the store and starts dirty tracking again; frames stay mapped
	flush() {
		this.sync();
		for (let f = 0; f < this.frames; f++) {
			const page = this.pageOf[f]!;
			if (page < 0) continue;
			const bytes = this.fv(f);
			let write: boolean;
			if (this.wtable) {
				write = this.dirty[f] === 1;
				if (write && this.verify) write = crc32(bytes) !== this.crc[f];
				this.wtable[page] = MISS_ENTRY;
				this.dirty[f] = 0;
			} else write = crc32(bytes) !== this.crc[f];
			if (write) {
				this.store.write(page, bytes);
				this.stored[page] = 1;
				this.writtenMap[page] = 1;
				this.stats.writebacks++;
			}
			if (!this.wtable) this.crc[f] = crc32(bytes);
		}
	}

	// 64 KiB pages that hold a changed translation page
	written(): number[] {
		const d = PAGE_SHIFT - this.pageShift;
		const out: number[] = [];
		for (let page = 0; page < this.entries; page++)
			if (this.writtenMap[page] && out[out.length - 1] !== page >> d) out.push(page >> d);
		return out;
	}

	mark() {
		this.writtenMap.fill(0);
	}

	// one 64 KiB page, read as the translation pages it holds
	readPage(page: number, into: Uint8Array) {
		const d = PAGE_SHIFT - this.pageShift;
		for (let k = 0; k < 1 << d; k++)
			this.readOne(
				(page << d) | k,
				into.subarray(k * this.pageBytes, (k + 1) * this.pageBytes)
			);
	}

	private readOne(page: number, into: Uint8Array) {
		this.sync();
		const f = this.frameOf[page]!;
		if (f >= 0) into.set(this.fv(f));
		else if (this.stored[page]) this.store.read(page, into);
		else if (!this.source?.read(page, into)) into.fill(0);
	}

	// every frame free and every heap page unmapped, over a restored checkpoint
	attach(base: PageSource, logicalBytes: number) {
		this.sync();
		const d = PAGE_SHIFT - this.pageShift;
		if (d === 0) this.source = base;
		else {
			// the checkpoint is read in 64 KiB pages; one stays cached while its translation pages are read
			const cache = new Uint8Array(WASM_PAGE);
			let held = -1;
			let have = false;
			this.source = {
				read: (page, into) => {
					const big = page >> d;
					if (held !== big) {
						have = base.read(big, cache);
						held = big;
					}
					if (!have) return false;
					const at = (page & ((1 << d) - 1)) * this.pageBytes;
					into.set(cache.subarray(at, at + this.pageBytes));
					return true;
				}
			};
		}
		this.logicalBytes = Math.max(logicalBytes, this.memory.buffer.byteLength);
		this.table.fill(MISS_ENTRY);
		this.wtable?.fill(MISS_ENTRY);
		for (let p = 0; p < this.entries; p++)
			if (this.identity[p]) {
				this.table[p] = 0;
				if (this.wtable) this.wtable[p] = 0;
			}
		this.frameOf.fill(-1);
		this.pageOf.fill(-1);
		this.mapped.fill(0);
		this.dirty.fill(0);
		this.stored.fill(0);
		this.free.length = 0;
		for (let f = this.frames - 1; f >= 0; f--) this.free.push(f);
		this.hand = 0;
		this.keep = -1;
		this.writtenMap.fill(0);
	}

	private sync() {
		if (this.buf === this.memory.buffer) return;
		this.buf = this.memory.buffer;
		this.table = new Int32Array(this.buf, this.layout.tableBase, this.entries);
		if (this.layout.writeTableBase !== undefined)
			this.wtable = new Int32Array(this.buf, this.layout.writeTableBase, this.entries);
		this.bytes = new Uint8Array(this.buf);
		this.fvs.fill(undefined);
	}

	view() {
		this.sync();
		return this.bytes;
	}

	private fv(f: number) {
		return (this.fvs[f] ??= new Uint8Array(
			this.buf!,
			this.phys[f]! * this.pageBytes,
			this.pageBytes
		));
	}

	isResident(page: number) {
		return this.frameOf[page]! >= 0;
	}

	private map(f: number, page: number) {
		this.table[page] = ((this.phys[f]! - page) * this.pageBytes) | 0;
		this.mapped[f] = 1;
	}

	private fill(f: number, page: number) {
		const bytes = this.fv(f);
		const t0 = performance.now();
		const crc = !this.wtable;
		let have = false;
		if (this.stored[page]) {
			this.store.read(page, bytes);
			have = true;
		} else if (this.source?.read(page, bytes)) have = true;
		if (have) {
			this.stats.hard++;
			const t1 = performance.now();
			if (crc) this.crc[f] = crc32(bytes);
			this.stats.fillMs += t1 - t0;
			if (crc) this.stats.crcMs += performance.now() - t1;
		} else {
			bytes.fill(0);
			this.stats.zero++;
			if (crc) {
				this.zeroCrc ??= crc32(new Uint8Array(this.pageBytes));
				this.crc[f] = this.zeroCrc;
			}
			this.stats.fillMs += performance.now() - t0;
		}
	}

	private evict(f: number) {
		const page = this.pageOf[f]!;
		const bytes = this.fv(f);
		let write: boolean;
		const t0 = performance.now();
		if (this.wtable) {
			write = this.dirty[f] === 1;
			if (write && this.verify) {
				write = crc32(bytes) !== this.crc[f];
				this.stats.crcMs += performance.now() - t0;
			}
			this.wtable[page] = MISS_ENTRY;
			this.dirty[f] = 0;
		} else {
			write = crc32(bytes) !== this.crc[f];
			this.stats.crcMs += performance.now() - t0;
		}
		if (write) {
			const t1 = performance.now();
			this.store.write(page, bytes);
			this.stored[page] = 1;
			this.writtenMap[page] = 1;
			this.stats.writebacks++;
			this.stats.evictMs += performance.now() - t1;
		} else this.stats.cleanEvictions++;
		this.table[page] = MISS_ENTRY;
		this.frameOf[page] = -1;
		this.pageOf[f] = -1;
		this.mapped[f] = 0;
		this.stats.evictions++;
	}

	private pick(): number {
		const free = this.free.pop();
		if (free !== undefined) return free;
		const n = this.frames;
		for (let step = 0; step < 4 * n; step++) {
			const c = this.hand;
			this.hand = c + 1 === n ? 0 : c + 1;
			if (c === this.keep) continue;
			if (this.mapped[c]) {
				this.mapped[c] = 0;
				this.table[this.pageOf[c]!] = MISS_ENTRY;
				if (this.wtable) this.wtable[this.pageOf[c]!] = MISS_ENTRY;
				this.stats.unmaps++;
				continue;
			}
			this.evict(c);
			return c;
		}
		throw new Error('folio.pager: no frame can be evicted');
	}

	private resident(page: number, write = false): number {
		let f = this.frameOf[page]!;
		if (f >= 0) {
			if (!this.mapped[f]) {
				this.map(f, page);
				this.stats.soft++;
			}
		} else {
			f = this.pick();
			this.fill(f, page);
			this.pageOf[f] = page;
			this.frameOf[page] = f;
			this.map(f, page);
		}
		if (write && this.wtable) {
			if (!this.dirty[f]) {
				this.stats.dirtyMarks++;
				if (this.verify) {
					const t0 = performance.now();
					this.crc[f] = crc32(this.fv(f));
					this.stats.crcMs += performance.now() - t0;
				}
				this.dirty[f] = 1;
			}
			this.wtable[page] = this.table[page]!;
		}
		return f;
	}

	private check(page: number, address: number, bytes: number) {
		if (
			!this.identity[page] &&
			(page < this.layout.heapStart || page * this.pageBytes >= this.logicalBytes)
		)
			throw new TranslationMiss(address >>> 0, bytes);
	}

	private deltaOf(page: number, address: number, bytes: number, write: boolean): number {
		this.check(page, address, bytes);
		if (!this.identity[page]) this.resident(page, write);
		return this.table[page]!;
	}

	private physOf(page: number): number {
		return this.identity[page] ? page : this.phys[this.frameOf[page]!]!;
	}

	// swaps the pages of two frames, or moves one page into a free frame
	private swap(g: number, h: number) {
		const bg = this.fv(g);
		const bh = this.fv(h);
		const rg = this.pageOf[g]!;
		const rh = this.pageOf[h]!;
		if (rg < 0) {
			bg.set(bh);
			this.free.splice(this.free.indexOf(g), 1);
			this.free.push(h);
		} else {
			const tmp = (this.tmp ??= new Uint8Array(this.pageBytes));
			tmp.set(bg);
			bg.set(bh);
			bh.set(tmp);
		}
		const mg = this.mapped[g]!;
		const cg = this.crc[g]!;
		const dg = this.dirty[g]!;
		this.mapped[g] = this.mapped[h]!;
		this.crc[g] = this.crc[h]!;
		this.dirty[g] = this.dirty[h]!;
		this.mapped[h] = mg;
		this.crc[h] = cg;
		this.dirty[h] = dg;
		this.pageOf[g] = rh;
		this.pageOf[h] = rg;
		this.frameOf[rh] = g;
		this.table[rh] = this.mapped[g] ? ((this.phys[g]! - rh) * this.pageBytes) | 0 : MISS_ENTRY;
		if (this.wtable)
			this.wtable[rh] = this.mapped[g] && this.dirty[g] ? this.table[rh]! : MISS_ENTRY;
		if (rg >= 0) {
			this.frameOf[rg] = h;
			this.table[rg] = this.mapped[h]
				? ((this.phys[h]! - rg) * this.pageBytes) | 0
				: MISS_ENTRY;
			if (this.wtable)
				this.wtable[rg] = this.mapped[h] && this.dirty[h] ? this.table[rg]! : MISS_ENTRY;
		}
	}

	// puts a resident heap page in the frame at physical page q
	private placeAt(page: number, q: number): boolean {
		const g = this.frameAtPhys.get(q);
		if (g === undefined || this.identity[page]) return false;
		const h = this.frameOf[page]!;
		if (h === g) return true;
		this.swap(g, h);
		this.stats.pairMoves++;
		return true;
	}

	// frames of two neighbouring pages must sit next to each other, because one delta serves both
	private pair(first: number, address: number, bytes: number, write: boolean): number {
		const next = first + 1;
		this.deltaOf(first, address, bytes, write);
		this.keep = this.identity[first] ? -1 : this.frameOf[first]!;
		try {
			this.deltaOf(next, next * this.pageBytes, bytes, write);
		} finally {
			this.keep = -1;
		}
		if (this.table[first] === this.table[next]) return this.table[first]!;
		const pf = this.physOf(first);
		const pn = this.physOf(next);
		let ok = this.placeAt(next, pf + 1) || this.placeAt(first, pn - 1);
		if (!ok && this.pairAt !== undefined)
			ok = this.placeAt(first, this.pairAt) && this.placeAt(next, this.pairAt + 1);
		if (!ok || this.table[first] !== this.table[next])
			throw new TranslationMiss(next * this.pageBytes, bytes, 'page straddle');
		return this.table[first]!;
	}

	private handle(pointer: number, offset: number, bytes: number, write: boolean): number {
		this.sync();
		const address = (pointer >>> 0) + offset;
		if (address > 0xffffffff) throw new TranslationMiss(address >>> 0, bytes, 'address wrap');
		const first = address >>> this.pageShift;
		const last = address + bytes - 1;
		if (last > 0xffffffff) throw new TranslationMiss(address, bytes, 'address wrap');
		if (last >>> this.pageShift === first) return this.deltaOf(first, address, bytes, write);
		this.stats.straddles++;
		return this.pair(first, address, bytes, write);
	}

	slow = (pointer: number, offset: number, bytes: number): number => {
		this.stats.slow++;
		return this.handle(pointer, offset, bytes, false);
	};

	slowWrite = (pointer: number, offset: number, bytes: number): number => {
		this.stats.wslow++;
		return this.handle(pointer, offset, bytes, true);
	};

	stackMiss = (pointer: number): void => {
		throw new TranslationMiss(pointer >>> 0, 0, 'stack window');
	};

	get imports() {
		return { folio: { slow: this.slow, slow_w: this.slowWrite, stack_miss: this.stackMiss } };
	}

	/** physical byte address of the start of a logical page, filled and mapped for the host */
	base(page: number, write = false): number {
		this.sync();
		if (this.identity[page]) return page * this.pageBytes;
		this.check(page, page * this.pageBytes, 0);
		const before = this.stats.hard + this.stats.zero;
		const f = this.resident(page, write);
		if (this.stats.hard + this.stats.zero !== before) this.stats.hostFaults++;
		return this.phys[f]! * this.pageBytes;
	}

	/** like `base`, with the frame of `keepPage` protected from the clock while this page fills */
	baseKeeping(page: number, write: boolean, keepPage: number): number {
		this.keep = this.identity[keepPage] ? -1 : this.frameOf[keepPage]!;
		try {
			return this.base(page, write);
		} finally {
			this.keep = -1;
		}
	}

	residentFrames() {
		return this.frames - this.free.length;
	}
}

interface Kind {
	bpe: number;
	ctor: new (n: number) => ArrayBufferView & { length: number };
	get: (dv: DataView, o: number) => number;
	put: (dv: DataView, o: number, v: number) => void;
}

type HeapName =
	'HEAP8' | 'HEAPU8' | 'HEAP16' | 'HEAPU16' | 'HEAP32' | 'HEAPU32' | 'HEAPF32' | 'HEAPF64';

const KINDS: Record<HeapName, Kind> = {
	HEAP8: {
		bpe: 1,
		ctor: Int8Array,
		get: (d, o) => d.getInt8(o),
		put: (d, o, v) => d.setInt8(o, v)
	},
	HEAPU8: {
		bpe: 1,
		ctor: Uint8Array,
		get: (d, o) => d.getUint8(o),
		put: (d, o, v) => d.setUint8(o, v)
	},
	HEAP16: {
		bpe: 2,
		ctor: Int16Array,
		get: (d, o) => d.getInt16(o, true),
		put: (d, o, v) => d.setInt16(o, v, true)
	},
	HEAPU16: {
		bpe: 2,
		ctor: Uint16Array,
		get: (d, o) => d.getUint16(o, true),
		put: (d, o, v) => d.setUint16(o, v, true)
	},
	HEAP32: {
		bpe: 4,
		ctor: Int32Array,
		get: (d, o) => d.getInt32(o, true),
		put: (d, o, v) => d.setInt32(o, v, true)
	},
	HEAPU32: {
		bpe: 4,
		ctor: Uint32Array,
		get: (d, o) => d.getUint32(o, true),
		put: (d, o, v) => d.setUint32(o, v, true)
	},
	HEAPF32: {
		bpe: 4,
		ctor: Float32Array,
		get: (d, o) => d.getFloat32(o, true),
		put: (d, o, v) => d.setFloat32(o, v, true)
	},
	HEAPF64: {
		bpe: 8,
		ctor: Float64Array,
		get: (d, o) => d.getFloat64(o, true),
		put: (d, o, v) => d.setFloat64(o, v, true)
	}
};

const UNSUPPORTED = new Set([
	'map',
	'forEach',
	'join',
	'reduce',
	'reduceRight',
	'find',
	'findIndex',
	'findLast',
	'every',
	'some',
	'reverse',
	'sort',
	'entries',
	'keys',
	'values',
	'lastIndexOf',
	'includes',
	'at',
	'filter',
	'toReversed',
	'toSorted',
	'with'
]);

export type HeapView = Record<string, any>;

/** the eight emscripten heap views over the logical address space, with every access translated */
export class LogicalHeap {
	readonly views: Record<keyof typeof KINDS, HeapView>;
	readonly sentinel = new ArrayBuffer(0);
	readonly stats = { copies: 0, copyBytes: 0, copyChunks: 0 };
	private dvBuf: ArrayBufferLike | undefined;
	private dvv!: DataView;
	readonly pager: Pager;
	constructor(pager: Pager) {
		this.pager = pager;
		this.views = Object.fromEntries(
			Object.entries(KINDS).map(([name, kind]) => [name, this.proxy(kind)])
		) as Record<keyof typeof KINDS, HeapView>;
	}

	private dv() {
		const bytes = this.pager.view();
		if (this.dvBuf !== bytes.buffer) {
			this.dvBuf = bytes.buffer;
			this.dvv = new DataView(bytes.buffer);
		}
		return this.dvv;
	}

	private span(
		address: number,
		length: number,
		fn: (at: number, n: number, done: number) => void,
		write = false
	) {
		if (address < 0 || address + length > 0x100000000)
			throw new RangeError('folio.pager: address range');
		let done = 0;
		while (done < length) {
			const a = address + done;
			const inPage = a & (this.pager.pageBytes - 1);
			const n = Math.min(length - done, this.pager.pageBytes - inPage);
			fn(this.pager.base(a >>> this.pager.pageShift, write) + inPage, n, done);
			done += n;
		}
	}

	read(address: number, length: number): Uint8Array {
		const out = new Uint8Array(length);
		this.span(address, length, (at, n, done) =>
			out.set(this.pager.view().subarray(at, at + n), done)
		);
		return out;
	}

	write(address: number, source: Uint8Array) {
		this.span(
			address,
			source.length,
			(at, n, done) => this.pager.view().set(source.subarray(done, done + n), at),
			true
		);
	}

	fill(address: number, value: number, length: number) {
		this.span(address, length, (at, n) => this.pager.view().fill(value, at, at + n), true);
	}

	copyWithin(target: number, start: number, end: number) {
		const n = end - start;
		if (n <= 0) return;
		this.stats.copies++;
		this.stats.copyBytes += n;
		if (this.pager.frames < 2) return this.write(target, this.read(start, n));
		if (target < 0 || start < 0 || target + n > 0x100000000 || end > 0x100000000)
			throw new RangeError('folio.pager: address range');
		// a chunk never crosses a page of the source or of the target; the order keeps an overlap exact
		const backward = target > start;
		const size = this.pager.pageBytes;
		const shift = this.pager.pageShift;
		let done = 0;
		while (done < n) {
			const left = n - done;
			let s: number;
			let t: number;
			let len: number;
			if (backward) {
				const sEnd = end - done;
				const tEnd = target + n - done;
				len = Math.min(left, ((sEnd - 1) & (size - 1)) + 1, ((tEnd - 1) & (size - 1)) + 1);
				s = sEnd - len;
				t = tEnd - len;
			} else {
				s = start + done;
				t = target + done;
				len = Math.min(left, size - (s & (size - 1)), size - (t & (size - 1)));
			}
			const from = this.pager.base(s >>> shift) + (s & (size - 1));
			const to = this.pager.baseKeeping(t >>> shift, true, s >>> shift) + (t & (size - 1));
			this.pager.view().copyWithin(to, from, from + len);
			this.stats.copyChunks++;
			done += len;
		}
	}

	/** the bytes up to the first NUL or `max`, as a copy */
	cstr(address: number, max = Infinity): Uint8Array {
		const chunks: Uint8Array[] = [];
		let total = 0;
		let a = address;
		while (total < max) {
			const inPage = a & (this.pager.pageBytes - 1);
			const limit = Math.min(this.pager.pageBytes - inPage, max - total);
			const at = this.pager.base(a >>> this.pager.pageShift) + inPage;
			const segment = this.pager.view().subarray(at, at + limit);
			const z = segment.indexOf(0);
			if (z >= 0) {
				chunks.push(segment.slice(0, z));
				total += z;
				break;
			}
			chunks.push(segment.slice());
			total += limit;
			a += limit;
		}
		if (chunks.length === 1) return chunks[0]!;
		const out = new Uint8Array(total);
		let at = 0;
		for (const c of chunks) {
			out.set(c, at);
			at += c.length;
		}
		return out;
	}

	private element(kind: Kind, index: number): number | undefined {
		const off = index * kind.bpe;
		if (off + kind.bpe > this.pager.logicalBytes) return undefined;
		const at =
			this.pager.base(off >>> this.pager.pageShift) + (off & (this.pager.pageBytes - 1));
		return kind.get(this.dv(), at);
	}

	private put(kind: Kind, index: number, value: number) {
		const off = index * kind.bpe;
		if (off + kind.bpe > this.pager.logicalBytes) return;
		const at =
			this.pager.base(off >>> this.pager.pageShift, true) +
			(off & (this.pager.pageBytes - 1));
		kind.put(this.dv(), at, value);
	}

	private proxy(kind: Kind): HeapView {
		const heap = this;
		const { bpe, ctor } = kind;
		const length = () => heap.pager.logicalBytes / bpe;
		const clamp = (v: number | undefined, dflt: number) => {
			if (v === undefined) return dflt;
			const n = Math.trunc(v) || 0;
			const len = length();
			return n < 0 ? Math.max(len + n, 0) : Math.min(n, len);
		};
		const slice = (a?: number, b?: number) => {
			const from = clamp(a, 0);
			const to = Math.max(clamp(b, length()), from);
			const bytes = heap.read(from * bpe, (to - from) * bpe);
			return new (ctor as any)(bytes.buffer);
		};
		const methods: Record<string, (...args: any[]) => any> = {
			slice,
			subarray(a?: number, b?: number) {
				const from = clamp(a, 0);
				const to = Math.max(clamp(b, length()), from);
				const shift = heap.pager.pageShift;
				const first = (from * bpe) >>> shift;
				if (to > from && (to * bpe - 1) >>> shift === first) {
					heap.pager.stats.viewDirty++;
					const at =
						heap.pager.base(first, true) + ((from * bpe) & (heap.pager.pageBytes - 1));
					return new (ctor as any)(heap.pager.memory.buffer, at, to - from);
				}
				return slice(from, to);
			},
			set(
				source: ArrayLike<number> & {
					BYTES_PER_ELEMENT?: number;
					buffer?: ArrayBufferLike;
					byteOffset?: number;
					byteLength?: number;
				},
				offset = 0
			) {
				if (offset < 0 || offset + source.length > length())
					throw new RangeError('offset is out of bounds');
				if (source.buffer && source.constructor === ctor)
					heap.write(
						offset * bpe,
						new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
					);
				else if (source.buffer && bpe === 1 && source.BYTES_PER_ELEMENT === 1)
					heap.write(
						offset,
						new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
					);
				else for (let i = 0; i < source.length; i++) heap.put(kind, offset + i, source[i]!);
				return undefined;
			},
			fill(value: number, start?: number, end?: number) {
				const from = clamp(start, 0);
				const to = clamp(end, length());
				if (bpe === 1) heap.fill(from, value & 255, Math.max(to - from, 0));
				else for (let i = from; i < to; i++) heap.put(kind, i, value);
				return this;
			},
			copyWithin(target: number, start: number, end?: number) {
				const t = clamp(target, 0);
				const s = clamp(start, 0);
				const e = clamp(end, length());
				const n = Math.min(e - s, length() - t);
				if (n > 0) heap.copyWithin(t * bpe, s * bpe, (s + n) * bpe);
				return this;
			},
			indexOf(value: number, from?: number) {
				if (bpe !== 1)
					throw new Error('folio.pager: indexOf on a wide view is not translated');
				const start = clamp(from, 0);
				for (let i = start; i < length(); i++)
					if (heap.element(kind, i) === value) return i;
				return -1;
			}
		};
		const bound = new Map<string, (...args: any[]) => any>();
		let self!: HeapView;
		self = new Proxy(new ctor(0), {
			get(_target, key) {
				if (typeof key === 'string') {
					const c = key.charCodeAt(0);
					if (c >= 48 && c <= 57) return heap.element(kind, +key);
					switch (key) {
						case 'length':
							return length();
						case 'byteLength':
							return heap.pager.logicalBytes;
						case 'byteOffset':
							return 0;
						case 'buffer':
							return heap.sentinel;
						case 'BYTES_PER_ELEMENT':
							return bpe;
						case 'constructor':
							return ctor;
					}
					const m = methods[key];
					if (m) {
						let f = bound.get(key);
						if (!f) bound.set(key, (f = (...args: any[]) => m.apply(self, args)));
						return f;
					}
					if (UNSUPPORTED.has(key))
						throw new Error(`folio.pager: ${key} on a heap view is not translated`);
				}
				return undefined;
			},
			set(_target, key, value) {
				if (typeof key === 'string' && key.charCodeAt(0) >= 48 && key.charCodeAt(0) <= 57) {
					heap.put(kind, +key, value);
					return true;
				}
				throw new TypeError(`folio.pager: cannot set ${String(key)} on a heap view`);
			}
		}) as HeapView;
		return self;
	}
}
