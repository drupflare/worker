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
