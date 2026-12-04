import type { SiteEnv } from '../env';
import type { SliceEnd } from './keel-stats';

/** pages a slice's evictions may write before it parks, when KEEL_WRITE_BUDGET is unset or invalid */
export const DEFAULT_WRITE_BUDGET = 1024;

/** wall ms at an await boundary before a slice parks, when KEEL_SLICE_WALL_MS is unset or invalid */
export const DEFAULT_SLICE_WALL_MS = 8_000;

/** the least the paged factor may be; L4 workerd, one run, varbase heavy step; the deployed rate is D-ladder step 3 */
export const PAGED_FACTOR_MIN = 1.86;

/** the most the paged factor may be; L4 workerd, one run, varbase heavy step; the deployed rate is D-ladder step 3 */
export const PAGED_FACTOR_MAX = 5.5;

/** L4 point at 800 frames; L4 workerd, one run, varbase heavy step; the deployed rate is D-ladder step 3 */
const L4_LOW = { frames: 800, factor: 4.9 };

/** L4 point at 1,300 frames; L4 workerd, one run, varbase heavy step; the deployed rate is D-ladder step 3 */
const L4_HIGH = { frames: 1_300, factor: 3.0 };

/** the positive whole number a var holds, or undefined */
function whole(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** pages an invocation's evictions may write, from KEEL_WRITE_BUDGET; default 512 */
export function writeBudget(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_WRITE_BUDGET) ?? DEFAULT_WRITE_BUDGET;
}

/** wall ms that parks a slice at an await boundary, from KEEL_SLICE_WALL_MS; default 8000 */
export function sliceWallMs(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_SLICE_WALL_MS) ?? DEFAULT_SLICE_WALL_MS;
}

/** the most pages a cut writes: every frame may be dirty, plus every identity page */
export function cutReserve(frames: number, identityPages: number): number {
	return frames + identityPages;
}

/** how many times slower the paged lane runs than native at this frame count */
export function pagedFactor(frames: number): number {
	if (!Number.isFinite(frames) || frames <= 0) return PAGED_FACTOR_MAX;
	const slope = (L4_HIGH.factor - L4_LOW.factor) / (L4_HIGH.frames - L4_LOW.frames);
	const line = L4_LOW.factor + (frames - L4_LOW.frames) * slope;
	return Math.min(PAGED_FACTOR_MAX, Math.max(PAGED_FACTOR_MIN, line));
}

/** native polls divided by the paged factor, at least 1 */
export function pagedPollBudget(nativePolls: number, frames: number): number {
	return Math.max(1, Math.floor(nativePolls / pagedFactor(frames)));
}

interface GovernorOptions {
	writeBudget: number;
	wallMs: number;
	now: () => number;
	arm: () => void;
}

/** parks a slice on the first of its write and wall rules; each rule arms at most once */
export class SliceGovernor {
	/** the rule that armed the interrupt, if one did */
	private armed?: 'writes' | 'wall';
	/** the clock reading when the governor was built */
	private readonly startedAt: number;
	/** the budgets, the clock and the interrupt the governor was built with */
	private readonly options: GovernorOptions;

	constructor(options: GovernorOptions) {
		this.options = options;
		this.startedAt = options.now();
	}

	/** arms once when the invocation's eviction writes reach the budget */
	noteWrites(total: number): void {
		if (total >= this.options.writeBudget) this.fire('writes');
	}

	/** arms once when the wall since construction reaches the limit; call only at an await boundary */
	noteBoundary(): void {
		if (this.options.now() - this.startedAt >= this.options.wallMs) this.fire('wall');
	}

	/** what ended the slice: 'done' when finished, otherwise the first rule that armed, else 'polls' */
	endedBy(parked: boolean, finished: boolean): SliceEnd {
		if (finished) return 'done';
		if (!parked) throw new Error('slice ended without parking or finishing');
		return this.armed ?? 'polls';
	}

	/** records the first rule that fires and arms the interrupt; later rules do nothing */
	private fire(rule: 'writes' | 'wall'): void {
		if (this.armed) return;
		this.armed = rule;
		this.options.arm();
	}
}

/** M4: how many times the write budget a refused park may run on before the slice is stopped */
export const DEFAULT_OVERRUN_FACTOR = 4;

/** `KEEL_OVERRUN_FACTOR`, default {@link DEFAULT_OVERRUN_FACTOR} */
export function overrunFactor(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_OVERRUN_FACTOR) ?? DEFAULT_OVERRUN_FACTOR;
}

/**
 * The eviction count that stops a slice whose park was refused (a C frame was live across the
 * interrupt). It doubles with each lost retry, so a long C frame that cannot be parked inside is
 * eventually allowed to finish instead of being retried at the same length forever.
 */
export function overrunCeiling(budget: number, factor: number, lost: number): number {
	return budget * factor * 2 ** Math.min(Math.max(0, lost), 4);
}

/** a slice that kept evicting past its ceiling, thrown from the store write so the wasm run unwinds */
export class SliceOverrun extends Error {
	constructor(
		readonly pages: number,
		readonly ceiling: number
	) {
		super(`slice wrote ${pages} pages past a ceiling of ${ceiling} with its park refused`);
		this.name = 'SliceOverrun';
	}
}
