/** the glue's view of guest memory, as `emitTunedGlue` exposes it */
export interface ViewedBinary {
	HEAPU8?: Uint8Array;
	wasmMemory?: WebAssembly.Memory;
	updateMemoryViews?: () => void;
}

/**
 * Rebinds the glue's heap views when the memory grew behind it. The glue binds them at init and after its
 * own grows; a host-side `memory.grow` detaches the old buffer, every view then reads `undefined` and drops
 * writes, and a run that prints spins in libc's write loop with no VM poll site. Refuses when the glue
 * cannot rebind, so the run fails typed instead of spinning to the CPU limit.
 */
export function freshViews(binary: ViewedBinary): void {
	// a detached buffer reads as length 0; a paged glue may bind a different live buffer on purpose
	if (!binary.wasmMemory || !binary.HEAPU8 || binary.HEAPU8.byteLength > 0) return;
	if (typeof binary.updateMemoryViews !== 'function')
		throw new Error('the interpreter heap views are detached and the glue cannot rebind them');
	binary.updateMemoryViews();
}
