import type { PagedGuest } from '@gmitch215/folio/continuation';
import type { HandleRecord, StreamRecord } from '../db/heap-store';
import { GROUP } from '../elastic/epoch-store';
import type { PagedStreamRoot, PagedStreamStore } from '../elastic/epoch-types';
import { DAILY_ROWS_QUOTA, MIN_AUTH_ROWS_FRACTION } from '../ops/meters/auth-budget';
import { loadPagedStreaming, PagedStreamError, savePagedStreaming } from './paged-stream';

/** the op the image's pages and root live under, apart from the continuation's `cut` */
export const PAGED_IMAGE_OP = 'image';

/** where the Drupal bake in `build:local` publishes the paged variant, under the asset root */
export const PAGED_IMAGE_DIR = 'bootimage/paged';

/**
 * Rows one import may write: the smallest share of the daily rows quota the auth budget allows
 * (`MIN_AUTH_ROWS_FRACTION`), so one object's import cannot take more than that share of a day.
 */
export const PAGED_IMAGE_ROWS_BUDGET = Math.floor(DAILY_ROWS_QUOTA * MIN_AUTH_ROWS_FRACTION);

/** pages per published chunk file; 16 is 1 MiB, one fetch */
export const PAGED_IMAGE_CHUNK_PAGES = 16;

const PAGE_BYTES = 65536;
const DIGEST_BYTES = 32;

/** the paged layout an image was baked under, as the arm's layout record names it */
export type PagedImageLayout = {
	moduleSha256: string;
	tableBase: number;
	writeTableBase?: number;
	identity: readonly (readonly [number, number])[];
	heapStart: number;
	frameRuns: readonly (readonly [number, number | null | undefined])[];
	pageShift?: number;
};

/** what a published paged image says it is; compared key by key before any byte is fetched */
export type PagedImageIndex = {
	version: 1;
	identity: Record<string, string>;
	byteLength: number;
	/** rows the import writes, derived from the pages at bake time and re-derived at import */
	rows: number;
	chunks: { file: string; pages: number[] }[];
	/** the host handles and open files the pages name by number */
	handles?: HandleRecord[];
	streams?: StreamRecord[];
};

/** the identity a paged image is valid under; `context` is the native boot context's digest */
export function pagedImageIdentity(
	layout: PagedImageLayout,
	frames: number,
	byteLength: number,
	context: string
): Record<string, string> {
	return {
		kind: 'paged',
		moduleSha256: layout.moduleSha256,
		tableBase: String(layout.tableBase),
		writeTableBase: String(layout.writeTableBase ?? ''),
		identity: JSON.stringify(layout.identity),
		heapStart: String(layout.heapStart),
		frameRuns: JSON.stringify(layout.frameRuns),
		pageShift: String(layout.pageShift ?? 16),
		frames: String(frames),
		byteLength: String(byteLength),
		context
	};
}

const REASON_BY_KEY: Record<string, string> = {
	frames: 'frame count differs',
	byteLength: 'logical length differs',
	context: 'context differs'
};

/** whether a published paged image may be used by this boot, and the named reason when it may not */
export type PagedImagePlan = { use: true } | { use: false; reason: string };

/** plans a paged boot against the published index; any key that differs names the reason */
export function pagedImagePlan(
	index: PagedImageIndex | undefined,
	identity: Record<string, string>
): PagedImagePlan {
	if (!index) return { use: false, reason: 'no paged image is published' };
	if (index.identity['kind'] !== 'paged') return { use: false, reason: 'not a paged image' };
	const keys = new Set([...Object.keys(index.identity), ...Object.keys(identity)]);
	for (const key of keys)
		if (index.identity[key] !== identity[key])
			return { use: false, reason: REASON_BY_KEY[key] ?? 'layout differs' };
	return { use: true };
}

/** the distinct row groups a set of pages occupies, which is the rows the store writes for them */
export function pagedImageRows(pages: readonly number[]): number {
	return new Set(pages.map((page) => Math.floor(page / GROUP))).size;
}

/** the index a stored root stands for: its identity and length, with no chunks to import */
export function pagedImageOfRoot(root: PagedStreamRoot): PagedImageIndex {
	return {
		version: 1,
		identity: root.identity ?? {},
		byteLength: root.byteLength,
		rows: 0,
		chunks: []
	};
}

/** a refused or failed import; `code` says which check refused it */
export class PagedImageError extends Error {
	constructor(
		readonly code: 'budget' | 'fetch' | 'write' | 'stage',
		detail: string
	) {
		super(detail);
	}
}

/**
 * Serialises a published paged checkpoint into chunk files and an index. Every page the root
 * names that the store can read is kept; a page it never wrote reads as zeros and is left out.
 */
export function bundlePagedImage(
	store: PagedStreamStore,
	root: PagedStreamRoot,
	identity: Record<string, string>,
	host: Pick<PagedImageIndex, 'handles' | 'streams'> = {}
): { index: PagedImageIndex; files: Record<string, Uint8Array> } {
	const count = root.byteLength / PAGE_BYTES;
	const page = new Uint8Array(PAGE_BYTES);
	const files: Record<string, Uint8Array> = {};
	const chunks: PagedImageIndex['chunks'] = [];
	let batch: { page: number; bytes: Uint8Array }[] = [];
	const seal = () => {
		if (batch.length === 0) return;
		const file = `chunk-${chunks.length}.bin`;
		const bytes = new Uint8Array(batch.length * PAGE_BYTES);
		batch.forEach((entry, i) => bytes.set(entry.bytes, i * PAGE_BYTES));
		files[file] = bytes;
		chunks.push({ file, pages: batch.map((entry) => entry.page) });
		batch = [];
	};
	const kept: number[] = [];
	for (let p = 0; p < count; p++) {
		const digest = root.hashes.subarray(p * DIGEST_BYTES, (p + 1) * DIGEST_BYTES);
		if (!store.read(root.epoch, p, page, digest)) continue;
		kept.push(p);
		batch.push({ page: p, bytes: page.slice() });
		if (batch.length === PAGED_IMAGE_CHUNK_PAGES) seal();
	}
	seal();
	return {
		index: {
			version: 1,
			identity,
			byteLength: root.byteLength,
			rows: pagedImageRows(kept),
			chunks,
			...host
		},
		files
	};
}

/** the outcome of an import: skipped when the published root already holds this identity */
export type PagedImageImport =
	{ skipped: true } | { skipped: false; epoch: number; pages: number; rows: number };

/**
 * Writes a published paged image into the object's own page store as one new epoch, then
 * publishes its root. The root is staged last, in `txn`, with the removal of older epochs, so a
 * crash before it leaves rows no root names and the previous image still restores.
 */
export async function importPagedImage(args: {
	store: PagedStreamStore;
	latest: PagedStreamRoot | undefined;
	index: PagedImageIndex;
	fetchChunk: (file: string) => Promise<Uint8Array>;
	rowsWritten: () => number;
	dropAbove: (epoch: number) => void;
	dropBelow: (epoch: number) => void;
	txn: <T>(fn: () => T) => T;
	budget?: number;
}): Promise<PagedImageImport> {
	const { store, latest, index } = args;
	if (index.identity['kind'] !== 'paged') throw new PagedImageError('stage', 'not a paged image');
	if (latest && pagedImagePlan(index, latest.identity ?? {}).use) return { skipped: true };

	const pages = index.chunks.flatMap((chunk) => chunk.pages);
	const rows = pagedImageRows(pages);
	const budget = args.budget ?? PAGED_IMAGE_ROWS_BUDGET;
	if (rows > budget)
		throw new PagedImageError(
			'budget',
			`image needs ${rows} rows, over the ${budget}-row import budget`
		);

	const committed = latest?.epoch ?? 0;
	args.dropAbove(committed);
	const before = args.rowsWritten();
	const hashes = new Uint8Array((index.byteLength / PAGE_BYTES) * DIGEST_BYTES);
	const zero = store.hash(new Uint8Array(PAGE_BYTES));
	for (let p = 0; p < index.byteLength / PAGE_BYTES; p++) hashes.set(zero, p * DIGEST_BYTES);

	for (const chunk of index.chunks) {
		let bytes: Uint8Array;
		try {
			bytes = await args.fetchChunk(chunk.file);
		} catch (e) {
			throw new PagedImageError('fetch', `${chunk.file}: ${(e as Error).message}`);
		}
		if (bytes.length !== chunk.pages.length * PAGE_BYTES)
			throw new PagedImageError('fetch', `${chunk.file} is ${bytes.length} bytes`);
		chunk.pages.forEach((page, i) => {
			const slice = bytes.subarray(i * PAGE_BYTES, (i + 1) * PAGE_BYTES);
			try {
				store.write(page, slice);
			} catch (e) {
				throw new PagedImageError('write', `page ${page}: ${(e as Error).message}`);
			}
			hashes.set(store.hash(slice), page * DIGEST_BYTES);
		});
	}
	try {
		store.flush();
	} catch (e) {
		throw new PagedImageError('write', (e as Error).message);
	}

	const epoch = committed + 1;
	try {
		args.txn(() => {
			store.publish({
				epoch,
				byteLength: index.byteLength,
				hashes,
				globals: {},
				identity: index.identity
			});
			args.dropBelow(epoch);
		});
	} catch (e) {
		throw new PagedImageError('stage', (e as Error).message);
	}
	return { skipped: false, epoch, pages: pages.length, rows: args.rowsWritten() - before };
}

/** the outcome of a restore: restored, or the named reason the paged boot falls back to a plain one */
export type PagedImageRestore =
	{ restored: true; epoch: number } | { restored: false; reason: string };

/**
 * Restores the published paged image into a paged guest through the checkpoint steps.
 *
 * Phase one reads every identity page the restore will copy, into scratch, before the guest is
 * touched. A failed read, a failed check or an identity page outside memory refuses here, and the
 * guest is as it was, so the caller can boot plain on the same session. Phase two copies those
 * pages and attaches the source. Its store reads are the staged ones, so only an error that is not
 * a named check can reach it after a guest write, and that one propagates: the memory is not known
 * to be clean then.
 */
export function restorePagedImage(
	store: PagedStreamStore,
	guest: PagedGuest,
	identity: Record<string, string>
): PagedImageRestore {
	const staged = new Map<number, { hit: boolean; bytes: Uint8Array }>();
	let pinned: PagedStreamRoot;
	try {
		const root = store.latest();
		if (!root) return { restored: false, reason: 'no paged image is published' };
		pinned = root;
		const count = root.byteLength / PAGE_BYTES;
		for (const [first, end] of guest.identityRanges)
			for (let page = first; page < end && page < count; page++) {
				if ((page + 1) * PAGE_BYTES > guest.memory.buffer.byteLength)
					throw new PagedStreamError('size', `identity page ${page} is outside memory`);
				const bytes = new Uint8Array(PAGE_BYTES);
				const digest = root.hashes.subarray(page * DIGEST_BYTES, (page + 1) * DIGEST_BYTES);
				staged.set(page, { hit: store.read(root.epoch, page, bytes, digest), bytes });
			}
	} catch (e) {
		return refusal(e);
	}
	const cached: PagedStreamStore = {
		latest: () => pinned,
		write: (page, bytes) => store.write(page, bytes),
		flush: () => store.flush(),
		hash: (bytes) => store.hash(bytes),
		publish: (value) => store.publish(value),
		read: (epoch, page, into, digest) => {
			const pre = epoch === pinned.epoch ? staged.get(page) : undefined;
			if (!pre) return store.read(epoch, page, into, digest);
			into.set(pre.bytes);
			return pre.hit;
		}
	};
	try {
		const root = loadPagedStreaming(cached, guest, { identity });
		return { restored: true, epoch: root!.epoch };
	} catch (e) {
		if (e instanceof PagedStreamError) return refusal(e);
		throw e;
	}
}

/**
 * Saves the guest as the store's next root over whatever root it holds. The cut runs inside `txn`;
 * the returned commit marks the guest once the root is durable.
 */
export function savePagedImage(
	store: PagedStreamStore,
	guest: PagedGuest,
	identity: Record<string, string>,
	txn: <T>(fn: () => T) => T = (fn) => fn()
): () => void {
	stagePagerPages(store, guest);
	return txn(() => savePagedStreaming(store, guest, { identity })).committed;
}

/**
 * The store a save writes through when it replaces the stored root. The previous root reads as
 * empty, so every page the guest holds is written at the new epoch and no older row is needed.
 */
export function freshCutView(store: PagedStreamStore): PagedStreamStore {
	return {
		latest: () => {
			const root = store.latest();
			return root
				? { epoch: root.epoch, byteLength: 0, hashes: new Uint8Array(0), globals: {} }
				: undefined;
		},
		write: (page, bytes) => store.write(page, bytes),
		flush: () => store.flush(),
		hash: (bytes) => store.hash(bytes),
		read: (epoch, page, into, digest) => store.read(epoch, page, into, digest),
		publish: (root) => store.publish(root)
	};
}

/**
 * Copies every page the pager wrote into the image store, and flushes it. The pager keeps those
 * pages in its own store, which a save does not read, so a save without this finds them missing.
 */
export function stagePagerPages(store: PagedStreamStore, guest: PagedGuest): number {
	// a page dirty in a frame is not in `written()` until it is written back
	guest.flush();
	const scratch = new Uint8Array(PAGE_BYTES);
	const pages = guest.written();
	for (const page of pages) {
		guest.readPage(page, scratch);
		store.write(page, scratch);
	}
	store.flush();
	return pages.length;
}

function refusal(e: unknown): PagedImageRestore {
	return {
		restored: false,
		reason: e instanceof PagedStreamError ? `${e.code}: ${e.message}` : (e as Error).message
	};
}
