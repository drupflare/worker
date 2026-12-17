import { UnzipInflate } from 'fflate';
import {
	checkName,
	DEVICE_TYPES,
	HIDDEN_OR_VENDORED,
	PHP_EXTENSION,
	S_IFLNK,
	S_IFMT,
	UNIX_HOST,
	type ZipFile,
	ZipRefused
} from './zip';

/** the budgets one streamed delivery is held to; counts and bytes, not the archive's size */
export interface StreamLimits {
	/** entries, directories included; one staged row per kept file */
	entries: number;
	/** expanded bytes of one file; a Durable Object row holds at most 2,199,995 */
	entryBytes: number;
	/** expanded bytes of every file together */
	expandedBytes: number;
	/** expanded over compressed, for one file over {@link StreamLimits.ratioFloorBytes} and for the whole */
	ratio: number;
	/** files below this size are exempt from the per-file ratio */
	ratioFloorBytes: number;
	/** wall milliseconds from the first byte to the end record */
	wallMs: number;
}

const MiB = 1024 * 1024;

/**
 * The budgets a delivery runs under. Entries and expanded bytes are plan and storage lines
 * (`config/quotas.yml`: 100,000 rows written a day on free, 5 GB of storage per account), not the
 * live set; the live set is one entry plus the name table, which is {@link DELIVERY_MEMORY_BYTES}.
 */
export const DELIVERY_LIMITS: Readonly<StreamLimits> = {
	entries: 10_000,
	entryBytes: 2_000_000,
	expandedBytes: 64 * MiB,
	ratio: 100,
	ratioFloorBytes: 64 * 1024,
	wallMs: 20_000
};

/** the memory one delivery may hold live; a choice, not a measurement */
export const DELIVERY_MEMORY_BYTES = 24 * MiB;

/** compressed bytes handed to the inflater per push; one push expands to at most ~1,032 times this */
const SLICE = 256;

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const EOCD_BYTES = 22;

/** what a streamed read leaves: the kept files were handed to the sink, one at a time */
export interface ZipStreamResult {
	folder: string;
	files: number;
	skipped: { path: string; why: string }[];
	totalBytes: number;
}

/** receives each kept file once it is whole; the bytes are not reused after the call */
export type ZipSink = (file: ZipFile) => void | Promise<void>;

interface Local {
	name: string;
	method: number;
	flags: number;
	compressed: number;
	expanded: number;
	offset: number;
}

interface Current {
	local: Local;
	remaining: number;
	kept: boolean;
	inflater?: UnzipInflate;
	out?: Uint8Array;
	written: number;
	finalSeen: boolean;
	failed?: string;
}

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number) =>
	(b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

/**
 * Reads a plugin or theme archive as it arrives and hands each kept file to `sink` once it is whole.
 *
 * Local headers are parsed here, not by fflate's `Unzip`, because a data descriptor (bit 3) means
 * the sizes come after the data, and this reader refuses those by name. Each deflated entry is fed
 * its exact compressed bytes to `UnzipInflate`, in slices of {@link SLICE} bytes, so an entry never
 * expands past its declared size by more than one slice. The central directory is checked against
 * the local headers at the end: counts, names, sizes, offsets, and the symlink and device rules,
 * which only the central directory can see. A refusal anywhere leaves the sink holding files the
 * caller must discard; the delivery does that by staging rows and committing only on success.
 *
 * @param chunks the archive, in any chunking
 * @param folder the package slug; every entry must sit under exactly this folder
 * @param sink receives each kept file, in archive order
 * @param limits the budgets, defaulting to {@link DELIVERY_LIMITS}
 * @param now the clock behind the wall budget
 */
export async function readZipStream(
	chunks: AsyncIterable<Uint8Array>,
	folder: string,
	sink: ZipSink,
	limits: StreamLimits = DELIVERY_LIMITS,
	now: () => number = Date.now
): Promise<ZipStreamResult> {
	return new StreamReader(folder, sink, limits, now).run(chunks);
}

class StreamReader {
	private parts: Uint8Array[] = [];
	private len = 0;
	private pos = 0;
	private readonly locals: Local[] = [];
	private readonly byOffset = new Map<number, Local>();
	private readonly names = new Map<string, string>();
	private readonly usedOffsets = new Set<number>();
	private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
	private expandedTotal = 0;
	private cdStart: number | undefined;
	private cdCount = 0;
	private sawEocd = false;
	private current: Current | undefined;
	private files = 0;
	private totalBytes = 0;
	private readonly skipped: { path: string; why: string }[] = [];

	constructor(
		private readonly folder: string,
		private readonly sink: ZipSink,
		private readonly limits: StreamLimits,
		private readonly now: () => number
	) {}

	async run(chunks: AsyncIterable<Uint8Array>): Promise<ZipStreamResult> {
		const started = this.now();
		for await (const chunk of chunks) {
			if (this.now() - started > this.limits.wallMs) {
				throw new ZipRefused(
					'delivery-budget',
					`the archive ran past ${this.limits.wallMs} ms`
				);
			}
			if (chunk.length > 0) {
				this.parts.push(chunk);
				this.len += chunk.length;
			}
			await this.drain();
		}
		await this.drain();
		if (this.current !== undefined) {
			throw new ZipRefused(
				'not-a-zip',
				'the stream ended inside an entry',
				this.current.local.name
			);
		}
		if (!this.sawEocd)
			throw new ZipRefused('not-a-zip', 'the stream ended before the end record');
		if (this.locals.length === 0) throw new ZipRefused('layout', 'the archive is empty');
		if (this.expandedTotal > Math.max(this.pos, 1) * this.limits.ratio) {
			throw new ZipRefused(
				'ratio',
				`the archive expands ${Math.round(this.expandedTotal / Math.max(this.pos, 1))} to 1`
			);
		}
		return {
			folder: this.folder,
			files: this.files,
			skipped: this.skipped,
			totalBytes: this.totalBytes
		};
	}

	private peek(n: number): Uint8Array {
		if (this.parts[0] !== undefined && this.parts[0].length >= n)
			return this.parts[0].subarray(0, n);
		const out = new Uint8Array(n);
		let at = 0;
		for (const part of this.parts) {
			const take = Math.min(part.length, n - at);
			out.set(part.subarray(0, take), at);
			at += take;
			if (at === n) break;
		}
		return out;
	}

	private take(n: number): Uint8Array {
		const out = this.peek(n);
		this.consume(n);
		return out;
	}

	private consume(n: number): void {
		let left = n;
		while (left > 0) {
			const head = this.parts[0] as Uint8Array;
			if (head.length <= left) {
				left -= head.length;
				this.parts.shift();
			} else {
				this.parts[0] = head.subarray(left);
				left = 0;
			}
		}
		this.len -= n;
		this.pos += n;
	}

	private async drain(): Promise<void> {
		for (;;) {
			if (this.current !== undefined) {
				if (!this.feedData(this.current)) return;
				await this.finishEntry(this.current);
				this.current = undefined;
				continue;
			}
			if (this.sawEocd) {
				if (this.len > 0) throw new ZipRefused('not-a-zip', 'bytes follow the end record');
				return;
			}
			if (this.len < 4) return;
			const sig = u32(this.peek(4), 0);
			if (sig === LOCAL) {
				if (this.len < LOCAL_BYTES) return;
				const fixed = this.peek(LOCAL_BYTES);
				const need = LOCAL_BYTES + u16(fixed, 26) + u16(fixed, 28);
				if (this.len < need) return;
				this.current = this.openEntry(this.take(need));
			} else if (sig === CENTRAL) {
				if (this.len < CENTRAL_BYTES) return;
				const fixed = this.peek(CENTRAL_BYTES);
				const need = CENTRAL_BYTES + u16(fixed, 28) + u16(fixed, 30) + u16(fixed, 32);
				if (this.len < need) return;
				this.checkCentral(this.take(need));
			} else if (sig === EOCD) {
				if (this.len < EOCD_BYTES) return;
				const fixed = this.peek(EOCD_BYTES);
				const comment = u16(fixed, 20);
				if (this.len < EOCD_BYTES + comment) return;
				this.checkEnd(this.take(EOCD_BYTES + comment));
			} else {
				throw new ZipRefused('not-a-zip', `an unknown record starts at byte ${this.pos}`);
			}
		}
	}

	/** parses a local header and judges what it can judge before any data is read */
	private openEntry(h: Uint8Array): Current {
		const flags = u16(h, 6);
		const method = u16(h, 8);
		const compressed = u32(h, 18);
		const expanded = u32(h, 22);
		const nameLength = u16(h, 26);
		const offset = this.pos - h.length;
		const name = this.decodeName(h.subarray(LOCAL_BYTES, LOCAL_BYTES + nameLength));
		checkName(name);
		if ((flags & 1) !== 0) throw new ZipRefused('encrypted', 'the entry is encrypted', name);
		if ((flags & 8) !== 0) {
			throw new ZipRefused(
				'data-descriptor',
				'the sizes follow the data; not read as a stream',
				name
			);
		}
		if (compressed === 0xffffffff || expanded === 0xffffffff) {
			throw new ZipRefused('zip64', 'zip64 archives are not read', name);
		}
		if (method !== 0 && method !== 8) {
			throw new ZipRefused('unsupported-compression', `method ${method}`, name);
		}
		const directory = name.endsWith('/');
		if (directory && expanded !== 0) {
			throw new ZipRefused('size-mismatch', 'a directory entry carries data', name);
		}
		if (!directory && method === 0 && compressed !== expanded) {
			throw new ZipRefused('size-mismatch', 'a stored entry has two sizes', name);
		}
		if (expanded > this.limits.entryBytes) {
			throw new ZipRefused(
				'entry-too-large',
				`${expanded} bytes, the cap is ${this.limits.entryBytes}`,
				name
			);
		}
		if (
			method === 8 &&
			expanded > this.limits.ratioFloorBytes &&
			expanded > Math.max(compressed, 1) * this.limits.ratio
		) {
			throw new ZipRefused(
				'ratio',
				`the file expands ${Math.round(expanded / Math.max(compressed, 1))} to 1`,
				name
			);
		}
		if (this.locals.length + 1 > this.limits.entries) {
			throw new ZipRefused(
				'too-many-entries',
				`${this.locals.length + 1} entries, the cap is ${this.limits.entries}`
			);
		}
		this.expandedTotal += expanded;
		if (this.expandedTotal > this.limits.expandedBytes) {
			throw new ZipRefused(
				'expanded-too-large',
				`${this.expandedTotal} bytes, the cap is ${this.limits.expandedBytes}`
			);
		}
		this.checkNameTable(name);
		this.checkLayout(name, directory);

		const local: Local = { name, method, flags, compressed, expanded, offset };
		this.locals.push(local);
		this.byOffset.set(offset, local);
		const rel = name.slice(this.folder.length + 1);
		const hidden = !directory && rel !== '' && HIDDEN_OR_VENDORED.test(rel);
		const kept = !directory && rel !== '' && !hidden;
		if (hidden)
			this.skipped.push({ path: rel, why: 'a hidden or vendored path that nothing mounts' });
		const current: Current = {
			local,
			remaining: compressed,
			kept,
			written: 0,
			finalSeen: false
		};
		if (kept) current.out = new Uint8Array(expanded);
		if (method === 8 && kept) {
			const inflater = new UnzipInflate();
			inflater.ondata = (err, dat, final) => {
				if (err) current.failed = `the data does not inflate: ${err.message}`;
				if (dat !== undefined && dat !== null && dat.length > 0) {
					if (current.out === undefined || current.written + dat.length > expanded) {
						current.failed ??= 'the data is longer than its header says';
					} else {
						current.out.set(dat, current.written);
						current.written += dat.length;
					}
				}
				if (final) current.finalSeen = true;
			};
			current.inflater = inflater;
		}
		return current;
	}

	/** feeds the current entry's bytes forward; false when the next bytes have not arrived */
	private feedData(c: Current): boolean {
		while (c.remaining > 0) {
			if (this.len === 0) return false;
			const method = c.local.method;
			const n = Math.min(
				c.remaining,
				this.len,
				method === 8 ? SLICE : Number.MAX_SAFE_INTEGER
			);
			const chunk = this.take(n);
			c.remaining -= n;
			if (c.inflater !== undefined) {
				c.inflater.push(chunk, c.remaining === 0);
			} else if (c.kept && c.out !== undefined) {
				if (c.written + chunk.length > c.local.expanded) {
					throw new ZipRefused(
						'size-mismatch',
						'the data is longer than its header says',
						c.local.name
					);
				}
				c.out.set(chunk, c.written);
				c.written += chunk.length;
			}
			if (c.failed !== undefined)
				throw new ZipRefused('size-mismatch', c.failed, c.local.name);
		}
		if (c.inflater !== undefined && !c.finalSeen) {
			c.inflater.push(new Uint8Array(0), true);
			if (c.failed !== undefined)
				throw new ZipRefused('size-mismatch', c.failed, c.local.name);
			if (!c.finalSeen) {
				throw new ZipRefused(
					'size-mismatch',
					'the data ends before its declared size',
					c.local.name
				);
			}
		}
		return true;
	}

	private async finishEntry(c: Current): Promise<void> {
		const { local } = c;
		if (c.kept && c.written !== local.expanded) {
			throw new ZipRefused(
				'size-mismatch',
				`the header says ${local.expanded} bytes and the data says ${c.written}`,
				local.name
			);
		}
		if (!c.kept || c.out === undefined) return;
		const rel = local.name.slice(this.folder.length + 1);
		this.files++;
		this.totalBytes += local.expanded;
		await this.sink({ path: rel, bytes: c.out });
	}

	/** one central directory record, matched to the local header it names */
	private checkCentral(h: Uint8Array): void {
		const made = u16(h, 4);
		const flags = u16(h, 8);
		const method = u16(h, 10);
		const compressed = u32(h, 20);
		const expanded = u32(h, 24);
		const nameLength = u16(h, 28);
		const external = u32(h, 38);
		const offset = u32(h, 42);
		const name = this.decodeName(h.subarray(CENTRAL_BYTES, CENTRAL_BYTES + nameLength));
		if ((flags & 1) !== 0) throw new ZipRefused('encrypted', 'the entry is encrypted', name);
		if ((flags & 8) !== 0) {
			throw new ZipRefused(
				'data-descriptor',
				'the sizes follow the data; not read as a stream',
				name
			);
		}
		if (method !== 0 && method !== 8) {
			throw new ZipRefused('unsupported-compression', `method ${method}`, name);
		}
		if (made >> 8 === UNIX_HOST) {
			const type = (external >>> 16) & S_IFMT;
			if (type === S_IFLNK) throw new ZipRefused('symlink', 'the entry is a symlink', name);
			if (DEVICE_TYPES.has(type)) {
				throw new ZipRefused('device-entry', 'the entry is a device, pipe or socket', name);
			}
		}
		if (this.cdStart === undefined) this.cdStart = this.pos - h.length;
		this.cdCount++;
		if (this.cdCount > this.locals.length) {
			throw new ZipRefused(
				'not-a-zip',
				'the directory lists more entries than the stream held'
			);
		}
		if (this.usedOffsets.has(offset)) {
			throw new ZipRefused('overlap', 'two directory records name one local header', name);
		}
		this.usedOffsets.add(offset);
		const local = this.byOffset.get(offset);
		if (local === undefined) {
			throw new ZipRefused(
				'not-a-zip',
				`directory entry ${this.cdCount - 1} names no local header`,
				name
			);
		}
		if (local.name !== name || local.method !== method) {
			throw new ZipRefused(
				'not-a-zip',
				'the directory disagrees with the local header',
				name
			);
		}
		if (local.compressed !== compressed || local.expanded !== expanded) {
			throw new ZipRefused(
				'size-mismatch',
				'the directory and the local header give different sizes',
				name
			);
		}
	}

	/** the end record: counts, offsets and sizes must agree with what the stream held */
	private checkEnd(h: Uint8Array): void {
		if (u16(h, 4) !== 0 || u16(h, 6) !== 0) {
			throw new ZipRefused('not-a-zip', 'the archive spans several disks');
		}
		const total = u16(h, 10);
		const size = u32(h, 12);
		const start = u32(h, 16);
		if (total === 0xffff || size === 0xffffffff || start === 0xffffffff) {
			throw new ZipRefused('zip64', 'zip64 archives are not read');
		}
		if (total !== this.locals.length || this.cdCount !== this.locals.length) {
			throw new ZipRefused(
				'not-a-zip',
				`the end record counts ${total} entries, the stream held ${this.locals.length}`
			);
		}
		const endAt = this.pos - h.length;
		const cdStart = this.cdStart ?? endAt;
		if (start !== cdStart || size !== endAt - cdStart) {
			throw new ZipRefused('not-a-zip', 'the end record places the directory somewhere else');
		}
		this.sawEocd = true;
	}

	/** the name rules that need the whole listing: duplicates and case collisions */
	private checkNameTable(name: string): void {
		const key = name.replace(/\/$/, '').toLowerCase();
		const first = this.names.get(key);
		if (first === undefined) this.names.set(key, name);
		else if (first === name)
			throw new ZipRefused('duplicate-name', 'the name appears twice', name);
		else throw new ZipRefused('case-collision', `differs from ${first} only in case`, name);
	}

	/** every entry sits under the one folder, and a file beside it is refused */
	private checkLayout(name: string, directory: boolean): void {
		const isFile = !directory && !name.includes('/');
		if (isFile && PHP_EXTENSION.test(name)) {
			throw new ZipRefused('php-outside-folder', 'a PHP file sits beside the folder', name);
		}
		if (isFile) throw new ZipRefused('layout', 'a file sits beside the folder', name);
		const top = name.split('/')[0] as string;
		if (top !== this.folder) {
			throw new ZipRefused(
				'layout',
				`the folder is ${top}, the package is ${this.folder}`,
				name
			);
		}
	}

	private decodeName(bytes: Uint8Array): string {
		try {
			return this.decoder.decode(bytes);
		} catch {
			throw new ZipRefused('invalid-name', 'the name is not valid UTF-8');
		}
	}
}
