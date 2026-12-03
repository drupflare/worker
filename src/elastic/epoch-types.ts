/** the value of a wasm global a checkpoint carries */
export type GlobalValue = number | bigint;

/** what a published root authenticates: the size, a SHA-256 digest of every logical page, and the cursor */
export interface PagedStreamRoot {
	/** the epoch the root publishes, one above the previous root's */
	epoch: number;
	/** the logical size in bytes, a whole number of 64 KiB pages */
	byteLength: number;
	/** 32 bytes per logical page, in page order */
	hashes: Uint8Array;
	/** the wasm globals to restore, by export name */
	globals: Record<string, GlobalValue>;
	/** the host cursor a cut carries, as the caller encoded it */
	state?: string;
	/** what the checkpoint is valid under; a load with different facts is refused */
	identity?: Record<string, string>;
}

/** what a streaming cut and a streaming restore need from the page store and the root */
export interface PagedStreamStore {
	/** the published root, authenticated; undefined when none exists. Throws when it fails its MAC */
	latest(): PagedStreamRoot | undefined;
	/** buffers one 64 KiB page into the pending epoch; the bytes may be reused by the caller afterwards */
	write(page: number, bytes: Uint8Array): void;
	/** moves every buffered page of the pending epoch into SQLite rows */
	flush(): void;
	/** copies the page at a published epoch into `into` after checking `digest`; false for a page never written, which reads as zeros */
	read(epoch: number, page: number, into: Uint8Array, digest: Uint8Array): boolean;
	/** SHA-256 of one page */
	hash(bytes: Uint8Array): Uint8Array;
	/** stages the root in the caller's open transaction; the page store advances only after that transaction commits */
	publish(root: PagedStreamRoot): void;
}
