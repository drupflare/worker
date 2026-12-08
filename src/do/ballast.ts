import type { SiteEnv } from '../env';

const MIB = 1_048_576;

/** the slice a ballast ladder runs in, from `KEEL_BALLAST_SLICE`, or undefined when it is off */
export function ballastSlice(env: SiteEnv | undefined): number | undefined {
	const n = Number(env?.KEEL_BALLAST_SLICE ?? 0);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** the most the ladder holds, `KEEL_BALLAST_MAX_MIB`, default 80 */
export function ballastMaxMiB(env: SiteEnv | undefined): number {
	const n = Number(env?.KEEL_BALLAST_MAX_MIB ?? 80);
	return Number.isSafeInteger(n) && n >= 4 ? n : 80;
}

/**
 * Holds ever more ballast, `stepMiB` at a time, tracing each rung before the next is taken, so the
 * last line before a reset names the most the isolate held. Everything is released at the end.
 * The meter reading is the platform's: nothing in the isolate can read it.
 */
export async function runBallast(opts: {
	maxMiB: number;
	stepMiB: number;
	wait: () => Promise<void>;
	onRung: (heldMiB: number) => void;
}): Promise<number> {
	const held: Uint8Array[] = [];
	let total = 0;
	while (total + opts.stepMiB <= opts.maxMiB) {
		held.push(new Uint8Array(opts.stepMiB * MIB).fill(1));
		total += opts.stepMiB;
		opts.onRung(total);
		await opts.wait();
	}
	held.length = 0;
	return total;
}
