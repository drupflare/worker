import { tick, type ServeDo } from './serve-do';

/** the object as the packed measurement specs drive it: the meter, the platform counter and the stats route */
export type Packed = ServeDo & { rowsWritten?: number };

/** the transaction seam the flush-curve specs use for one-transaction batches */
export type Txn = {
	execTxn(req: { statements: { sql: string; params?: unknown[] }[] }): { ok: boolean };
};

/** cumulative readings; a cell is the difference of two of them */
export type Reading = { meter: number; physical: number; flushes: number; segments: number };

/**
 * How the fragment counts are read. `direct` takes them from the store instance; `fetch` goes
 * through `/__stats`. The fetch path is a request, and a request is not free of charge, so the
 * flush-curve control reads both to show whether it moves the meter.
 */
export type Via = 'direct' | 'fetch';

type FragmentStats = { flushes?: number | null; segments?: number | null };

/** the meter, the platform's counter and the fragment store's counts, read at one instant */
export async function reading(site: Packed, via: Via = 'direct'): Promise<Reading> {
	const meter = site.dailyRows();
	const physical = site.rowsWritten ?? 0;
	let stats: FragmentStats | undefined;
	if (via === 'direct') {
		stats = (site as unknown as { fragment?: { stats(): FragmentStats } }).fragment?.stats();
	} else {
		const res = await site.fetch(new Request('https://do.local/__stats'));
		stats = ((await res.json()) as { fragment?: FragmentStats }).fragment;
	}
	return {
		meter,
		physical,
		flushes: stats?.flushes ?? 0,
		segments: stats?.segments ?? 0
	};
}

/**
 * The rows and flushes `fn` causes.
 *
 * A turn boundary on each side: packed writes flush in a microtask after the statement, so the
 * tick before the first reading empties any setup write and the tick after `fn` lands its flush.
 */
export async function measure(
	site: Packed,
	fn: () => void | Promise<void>,
	via: Via = 'direct'
): Promise<Reading> {
	await tick();
	const before = await reading(site, via);
	await fn();
	await tick();
	const after = await reading(site, via);
	return {
		meter: after.meter - before.meter,
		physical: after.physical - before.physical,
		flushes: after.flushes - before.flushes,
		segments: after.segments - before.segments
	};
}

/** one `[packed-fills]` line, the only shape `scripts/measure/packed-fills.ts` reads back */
export function emit(record: Record<string, unknown>): void {
	console.log(`[packed-fills] ${JSON.stringify(record)}`);
}
