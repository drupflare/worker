import type { PagedGuest } from '@gmitch215/folio/continuation';
import type { GlobalValue, PagedStreamRoot, PagedStreamStore } from '../elastic/epoch-types';

const pageBytes = 65536;
const digestBytes = 32;

/** a refused or failed check in a streaming cut or restore; `code` names the check */
export class PagedStreamError extends Error {
	constructor(
		readonly code: 'identity' | 'epoch' | 'retired' | 'globals' | 'manifest' | 'hash' | 'size',
		detail: string
	) {
		super(detail);
	}
}

/** what a streaming cut records alongside the pages */
export interface StreamCutOptions {
	/** mutable or immutable wasm globals to record, by export name */
	globals?: Record<string, WebAssembly.Global>;
	/** the host cursor, as the caller encodes it */
	state?: string;
	/** what the checkpoint is valid under; a restore with different facts is refused */
	identity?: Record<string, string>;
}

/** the outcome of a streaming cut */
export interface StreamCut {
	/** the epoch the cut published */
	epoch: number;
	/** identity pages this cut wrote; heap pages were written by the pager */
	identityWritten: number;
	/** heap pages this cut hashed */
	pagesHashed: number;
	/** marks the guest's written pages as committed; call after the root is staged */
	committed(): void;
}

/** commits the guest's changed pages and a new root; the pager has already written the heap pages it changed */
export function savePagedStreaming(
	store: PagedStreamStore,
	guest: PagedGuest,
	options: StreamCutOptions = {}
): StreamCut {
	const logical = guest.logicalBytes;
	if (!wholePages(logical))
		throw new PagedStreamError('size', 'logical size must be whole pages');
	const previous = store.latest();
	if (previous) {
		if (previous.byteLength > logical)
			throw new PagedStreamError('size', 'logical space shrank');
		checkManifest(previous);
	}
	const count = logical / pageBytes;
	const scratch = new Uint8Array(pageBytes);
	const zero = digest(store, scratch);
	const hashes = new Uint8Array(count * digestBytes);
	for (let page = 0; page < count; page++) hashes.set(zero, page * digestBytes);
	if (previous) hashes.set(previous.hashes);

	guest.flush();
	const physical = new Uint8Array(guest.memory.buffer);
	let identityWritten = 0;
	for (const [first, end] of guest.identityRanges) {
		for (let page = first; page < end && page < count; page++) {
			const bytes = pageView(physical, page);
			const sum = digest(store, bytes);
			hashes.set(sum, page * digestBytes);
			const prior = previous && priorDigest(previous, page);
			if (!prior || !sameBytes(prior, sum)) {
				store.write(page, bytes);
				identityWritten++;
			}
		}
	}

	let pagesHashed = 0;
	for (const page of guest.written()) {
		if (page < 0 || page >= count || inRanges(guest.identityRanges, page))
			throw new RangeError('invalid heap page');
		guest.readPage(page, scratch);
		hashes.set(digest(store, scratch), page * digestBytes);
		pagesHashed++;
	}
	store.flush();

	const epoch = (previous?.epoch ?? 0) + 1;
	store.publish({
		epoch,
		byteLength: logical,
		hashes,
		globals: globalValues(options.globals),
		state: options.state,
		identity: options.identity
	});
	return { epoch, identityWritten, pagesHashed, committed: () => guest.mark() };
}

/** restores the newest root into the guest; identity pages are copied now and heap pages on first read */
export function loadPagedStreaming(
	store: PagedStreamStore,
	guest: PagedGuest,
	options: {
		globals?: Record<string, WebAssembly.Global>;
		identity?: Record<string, string>;
		expectEpoch?: number;
	} = {}
): PagedStreamRoot | undefined {
	const root = store.latest();
	if (!root) return undefined;
	checkManifest(root);
	if (options.expectEpoch !== undefined && root.epoch !== options.expectEpoch)
		throw new PagedStreamError(
			'epoch',
			`checkpoint is epoch ${root.epoch}, not ${options.expectEpoch}`
		);
	if (!sameMap(root.identity ?? {}, options.identity ?? {}))
		throw new PagedStreamError('identity', 'checkpoint identity does not match');
	const globals = options.globals ?? {};
	if (!sameKeys(Object.keys(globals), Object.keys(root.globals)))
		throw new PagedStreamError('globals', 'checkpoint globals do not match');

	const physical = new Uint8Array(guest.memory.buffer);
	for (const [first, end] of guest.identityRanges) {
		for (let page = first; page < end && page * pageBytes < root.byteLength; page++) {
			const bytes = pageView(physical, page);
			if (!store.read(root.epoch, page, bytes, digestAt(root, page))) bytes.fill(0);
		}
	}
	for (const [name, global] of Object.entries(globals)) global.value = root.globals[name];
	guest.attach(
		{
			read(page, into) {
				if (page < 0 || page * pageBytes >= root.byteLength) return false;
				return store.read(root.epoch, page, into, digestAt(root, page));
			}
		},
		root.byteLength
	);
	return root;
}

function wholePages(bytes: number): boolean {
	return Number.isSafeInteger(bytes) && bytes >= 0 && bytes % pageBytes === 0;
}

function checkManifest(root: PagedStreamRoot): void {
	if (
		!wholePages(root.byteLength) ||
		root.hashes.length !== (root.byteLength / pageBytes) * digestBytes
	)
		throw new PagedStreamError('manifest', 'checkpoint hashes do not cover its pages');
}

function digest(store: PagedStreamStore, bytes: Uint8Array): Uint8Array {
	const out = store.hash(bytes);
	if (out.length !== digestBytes)
		throw new PagedStreamError('hash', 'page digest must be 32 bytes');
	return out;
}

function digestAt(root: PagedStreamRoot, page: number): Uint8Array {
	return root.hashes.subarray(page * digestBytes, (page + 1) * digestBytes);
}

function priorDigest(root: PagedStreamRoot, page: number): Uint8Array | undefined {
	return (page + 1) * digestBytes <= root.hashes.length ? digestAt(root, page) : undefined;
}

function pageView(physical: Uint8Array, page: number): Uint8Array {
	const end = (page + 1) * pageBytes;
	if (end > physical.length)
		throw new PagedStreamError('size', `identity page ${page} is outside memory`);
	return physical.subarray(page * pageBytes, end);
}

function inRanges(ranges: readonly (readonly [number, number])[], page: number): boolean {
	return ranges.some(([first, end]) => page >= first && page < end);
}

function globalValues(
	globals: Record<string, WebAssembly.Global> = {}
): Record<string, GlobalValue> {
	return Object.fromEntries(
		Object.entries(globals).map(([name, global]) => [name, global.value as GlobalValue])
	);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
	return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

function sameMap(a: Record<string, string>, b: Record<string, string>): boolean {
	return (
		sameKeys(Object.keys(a), Object.keys(b)) && Object.keys(a).every((key) => a[key] === b[key])
	);
}
