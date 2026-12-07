import type { SitePhpDurableObject } from '../site-do';

/**
 * N10: the parts of the isolate meter Keel can see, in bytes: the arena, the epoch store's pool, the
 * pages written since the last commit (pending writes), and the guest's logical size. The meter also
 * holds compiled code and the JS heap, which no API here reads; the difference to the meter is theirs.
 */
export function meterParts(
	site: SitePhpDurableObject,
	session:
		| {
				pager?: { logicalBytes: number; memory?: WebAssembly.Memory };
				epochStore?: { storedBytes: number; peakBytes: number; pagesWritten: number };
		  }
		| undefined
): Record<string, number> {
	const memory =
		session?.pager?.memory ??
		(site.php?.binary as unknown as { wasmMemory?: WebAssembly.Memory } | undefined)
			?.wasmMemory;
	return {
		arenaBytes: memory?.buffer.byteLength ?? 0,
		poolBytes: session?.epochStore?.storedBytes ?? 0,
		poolPeakBytes: session?.epochStore?.peakBytes ?? 0,
		pendingWriteBytes: (session?.epochStore?.pagesWritten ?? 0) * 65536,
		logicalBytes: session?.pager?.logicalBytes ?? 0
	};
}
