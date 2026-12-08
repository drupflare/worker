import type { SiteEnv } from '../env';

/** M2 (follow-up 7): the paged boot, mount included, gets this long before the slice fails typed */
export const BOOT_DEADLINE_MS = 12_000;
/** M2: the park probe after `booted` gets this long */
export const PROBE_DEADLINE_MS = 5_000;

/** a slice that waited past a deadline in one of its phases; its marker makes the next firing count it lost */
export class SliceStalled extends Error {
	constructor(
		readonly phase: string,
		readonly ms: number
	) {
		super(`slice stalled in ${phase} for ${ms} ms`);
		this.name = 'SliceStalled';
	}
}

/** an env override in whole milliseconds, else `fallback` */
export function deadlineMs(env: SiteEnv | undefined, key: string, fallback: number): number {
	const n = Number((env as Record<string, unknown> | undefined)?.[key]);
	return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * Settles with `work`, or rejects with {@link SliceStalled} after `ms`. It does not cancel `work`:
 * a fetch passes its own `AbortSignal` for that (see the cartridge mount). Synchronous PHP cannot be
 * bounded this way; the poll ceiling and the overrun ceiling bound that.
 */
export async function withDeadline<T>(work: Promise<T>, ms: number, phase: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stall = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new SliceStalled(phase, ms)), ms);
	});
	try {
		return await Promise.race([work, stall]);
	} finally {
		clearTimeout(timer);
	}
}

/** N1: the run phase's awaits (park fetches, host calls) get this long; a synchronous span cannot be cut by it */
export const RUN_DEADLINE_MS = 30_000;

/**
 * N1 and section 9 Q8: `withDeadline` that also aborts `controller` when it fires, so work that holds
 * the signal (a park fetch, the hook) stops instead of finishing late beside the next attempt.
 */
export async function withCancellingDeadline<T>(
	work: (signal: AbortSignal) => Promise<T>,
	ms: number,
	phase: string,
	controller = new AbortController()
): Promise<T> {
	try {
		return await withDeadline(work(controller.signal), ms, phase);
	} catch (e) {
		if (e instanceof SliceStalled) controller.abort(e);
		throw e;
	}
}

/**
 * N16: a park fetch that first commits what the slice has pending. The platform holds an outgoing
 * fetch until the pending writes are durable anyway (run P, P-C); syncing first makes that wait one
 * bounded commit, timed, and inside the deadline, and the fetch carries the deadline's signal.
 */
export function syncedFetch(
	sync: () => Promise<void>,
	inner: typeof fetch,
	signal: AbortSignal,
	note: (syncMs: number, fetchMs: number) => void
): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const t0 = Date.now();
		await sync();
		const t1 = Date.now();
		if (signal.aborted) throw signal.reason;
		try {
			return await inner(input, {
				...init,
				signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal
			});
		} finally {
			note(t1 - t0, Date.now() - t1);
		}
	}) as typeof fetch;
}
