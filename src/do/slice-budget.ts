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

/**
 * The most polls a paged slice may run. Deployed slices at the first cap (1.2M) ran from 1 to 98 s of
 * CPU per million polls; the ones that cost over 30 s were thrashing frames, which
 * {@link DEFAULT_SLICE_DECODES} bounds. At the ordinary worst of 20 s per million, 600,000 is 12 s.
 */
export const DEFAULT_MAX_SLICE_POLLS = 600_000;

/** the least KEEL_MAX_SLICE_POLLS may be; a smaller value is read as unset */
const MIN_MAX_SLICE_POLLS = 100_000;

/** the most polls one paged slice may run, from KEEL_MAX_SLICE_POLLS; default 600,000 */
export function maxSlicePolls(env: SiteEnv | undefined): number {
	const set = env && 'KEEL_MAX_SLICE_POLLS' in env ? whole(env.KEEL_MAX_SLICE_POLLS) : undefined;
	return set !== undefined && set >= MIN_MAX_SLICE_POLLS ? set : DEFAULT_MAX_SLICE_POLLS;
}

/** the slice wall a boost aims at; a slice at the slowest deployed rate already takes longer */
const BOOST_TARGET_MS = 4_000;
/** a paged slice starts well under the cap, so the boost runs past what the ceiling allows */
const MAX_SLICE_BOOST = 16;
/** the most polls a boosted slice may run, in slice caps */
export const BOOST_CEILING = 4;

/**
 * How many times its own size the next chained slice may run, from how long the last one took.
 * Ending a slice saves its pages, so a host that runs PHP fast should end fewer of them. A clock
 * that did not move reads as unknown and earns nothing.
 */
export function nextSliceBoost(boost: number, elapsedMs: number): number {
	if (!(elapsedMs >= 1)) return 1;
	const fit = Math.floor((boost * BOOST_TARGET_MS) / elapsedMs);
	return Math.max(1, Math.min(MAX_SLICE_BOOST, boost * 2, fit));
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

/**
 * The most page decodes a paged slice may run. A slice that thrashes its frames faults on nearly every
 * access and decodes a 64 KiB page each time, so polls stop tracking CPU: deployed slices under the
 * poll cap ran 80 to 117 s of CPU. About 1 ms a decode puts 6,000 near 6 s; the constant is a guess
 * until a deployed run reads decodes against cpuTime.
 */
export const DEFAULT_SLICE_DECODES = 6_000;

/** the least KEEL_SLICE_DECODES may be; a smaller value is read as unset */
const MIN_SLICE_DECODES = 500;

/** the most page decodes one paged slice may run, from KEEL_SLICE_DECODES; default 6,000 */
export function sliceDecodes(env: SiteEnv | undefined): number {
	const set = env && 'KEEL_SLICE_DECODES' in env ? whole(env.KEEL_SLICE_DECODES) : undefined;
	return set !== undefined && set >= MIN_SLICE_DECODES ? set : DEFAULT_SLICE_DECODES;
}

interface GovernorOptions {
	writeBudget: number;
	/** decodes the slice may run before it parks; absent for no rule */
	decodeBudget?: number;
	wallMs: number;
	now: () => number;
	arm: () => void;
}

/** parks a slice on the first of its write and wall rules; each rule arms at most once */
export class SliceGovernor {
	/** the rule that armed the interrupt, if one did */
	private armed?: 'writes' | 'wall' | 'decodes';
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

	/** arms once when the decodes since the slice began reach the budget */
	noteDecodes(sinceStart: number): void {
		const budget = this.options.decodeBudget;
		if (budget !== undefined && sinceStart >= budget) this.fire('decodes');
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
	private fire(rule: 'writes' | 'wall' | 'decodes'): void {
		if (this.armed) return;
		this.armed = rule;
		this.options.arm();
	}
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

/** N4: bytes one attempt may evict before it stops, `KEEL_ATTEMPT_MIB`, default 128 MiB, fixed across lost counts */
export const DEFAULT_ATTEMPT_MIB = 128;

/** N4: the attempt ceiling as pages of 64 KiB */
export function attemptPageCeiling(env: SiteEnv | undefined): number {
	const mib = whole(env?.KEEL_ATTEMPT_MIB) ?? DEFAULT_ATTEMPT_MIB;
	return Math.max(64, Math.floor((mib * 1024 * 1024) / 65536));
}

/** G10: the paged lane runs with the cycle collector off unless `KEEL_PAGED_GC=on` */
export function pagedGcOff(env: SiteEnv | undefined): boolean {
	return String(env?.KEEL_PAGED_GC ?? 'off') !== 'on';
}

/**
 * N3: the first wasm frames of the stack at the overrun (indexes resolve through the build's function
 * map), and the eviction counts; written into the marker so the next attempt can report them
 */
export function overrunCapture(
	stack: string | undefined,
	evicted: number,
	store: { rowsWritten: number; distinctWritten?: number }
): Record<string, number | string> {
	const frames = (stack ?? '')
		.split('\n')
		.map((line) => /wasm-function\[(\d+)\]/.exec(line)?.[1])
		.filter((x): x is string => x !== undefined)
		.slice(0, 8);
	return {
		evicted,
		rows: store.rowsWritten,
		distinct: store.distinctWritten ?? -1,
		wasm: frames.join(',')
	};
}

/** N15: stored bytes one commit may carry, `KEEL_COMMIT_MIB`, default 64 MiB (below the platform's knee, run P) */
export const DEFAULT_COMMIT_MIB = 56;

/** N15: the per-commit budget in bytes */
export function commitBudgetBytes(env: SiteEnv | undefined): number {
	const mib = whole(env?.KEEL_COMMIT_MIB) ?? DEFAULT_COMMIT_MIB;
	return Math.max(8, mib) * 1024 * 1024;
}

/**
 * N15: the governor's raw page budget. With the codec on, stored bytes bound the slice (and the overrun
 * backstop bounds a run that does not compress), so a raw 1,024-page rule would park a compressing slice
 * at a third of its byte budget; only an explicit `KEEL_WRITE_BUDGET` still applies.
 */
export function governorWriteBudget(env: SiteEnv | undefined, compressing: boolean): number {
	const set = whole(env?.KEEL_WRITE_BUDGET);
	if (set !== undefined) return set;
	return compressing ? Number.MAX_SAFE_INTEGER : DEFAULT_WRITE_BUDGET;
}

/**
 * N15: whether a running count has moved into a new multiple of `every` since `last`. The page count
 * moves by up to 8 per row written, so `n % every === 0` can be stepped over.
 */
export function crossedEvery(last: number, n: number, every: number): boolean {
	return Math.floor(n / every) > Math.floor(last / every);
}

/**
 * N15: whether a slice should park now: the stored bytes it has written plus the most its cut can add
 * (every resident dirty page, at the store's running ratio) reach the budget. The cut is bounded by the
 * frames, so the commit never carries more than the budget.
 */
/**
 * G26: what a cut can add beyond the rows already written and the pool, counted at the raw page size
 * (no codec credit), plus the identity pages and the root. The bound no longer depends on a running
 * ratio, so a commit cannot carry more than the budget plus this allowance: by construction.
 */
export const CUT_ALLOWANCE_BYTES = 89 * 65_536 + 1_048_576;

/**
 * N15 and G26: whether a slice should park now. `storedSoFar` is the stored bytes written and pooled;
 * every page still dirty in a frame is counted at 64 KiB, so the commit is at most `budget` plus
 * {@link CUT_ALLOWANCE_BYTES}. `_ratio` is kept for callers and no longer read.
 */
export function commitBudgetReached(
	storedSoFar: number,
	dirtyPages: number,
	frames: number,
	_ratio: number,
	budget: number
): boolean {
	return storedSoFar + Math.min(dirtyPages, frames) * 65_536 + CUT_ALLOWANCE_BYTES >= budget;
}

/** G26: the largest commit a parked slice can carry, for the 30 s line: budget plus the allowance */
export function worstParkedCommitBytes(budget: number): number {
	return budget + CUT_ALLOWANCE_BYTES;
}

/** how many times the raw ceiling the pages a slice WRITES (a page evicted again counts again) may reach; an assumed backstop for a thrash that no commit carries */
export const THRASH_WRITES_FACTOR = 16;

/**
 * N4 with N15: an attempt overruns when its stored bytes pass twice the per-commit budget, or, as a
 * backstop for incompressible pages, when the distinct raw pages it holds pass the raw ceiling (four
 * times it while the codec is shrinking pages). A raw-only ceiling would stop a compressing slice before
 * its byte budget. A commit carries each page once, so the page backstop counts distinct pages; a
 * slice that thrashes its frames (varbase's update report evicted 8,195 pages for 2,100 distinct ones)
 * is stopped only past {@link THRASH_WRITES_FACTOR} times the ceiling in page writes.
 */
export function overrunReached(
	storedBytes: number,
	distinctPages: number,
	commitBudget: number,
	rawCeilingPages: number,
	compressing: boolean,
	pageWrites: number = distinctPages
): boolean {
	const ceiling = rawCeilingPages * (compressing ? 4 : 1);
	return (
		storedBytes > 2 * commitBudget ||
		distinctPages > ceiling ||
		pageWrites > ceiling * THRASH_WRITES_FACTOR
	);
}

/**
 * G23: the attempt a retry after a lost slice carries. The slice's marker holds the phase it reached and,
 * after an overrun, `overran`; rebuilding the record from the prior attempt dropped the second, so the
 * next firing retried at the same size and overran again.
 */
export function retryAttempt<A extends object>(
	prior: A,
	marker: { phase?: string; overran?: boolean } | undefined,
	error: unknown
): A & { phase?: string; overran?: boolean } {
	const overran = marker?.overran === true || error instanceof SliceOverrun;
	return {
		...prior,
		...(marker?.phase ? { phase: marker.phase } : {}),
		...(overran ? { overran: true } : {})
	};
}

/** G22: the epoch store's pool with the codec on, `KEEL_POOL_MIB`, default 6 MiB of stored forms (32 reset the isolate, run K) */
export const DEFAULT_CODEC_POOL_MIB = 6;
/** G22: the pool for the attempt after an overrun, `KEEL_OVERRUN_POOL_MIB`, default 6 MiB */
export const DEFAULT_OVERRUN_POOL_MIB = 6;

/**
 * G22: the pool the epoch store gets. Without the codec it keeps the configured raw pool. With it, the
 * pool is the lever against a poll-free span that thrashes the frames, and an overrun's retry gets the
 * larger pool instead of the 104 MiB arena, which would cost 40 MiB of the meter's margin for less.
 */
export function epochPoolBytes(
	env: SiteEnv | undefined,
	configured: number,
	codecOn: boolean,
	overran: boolean
): number {
	if (!codecOn) return configured;
	const mib = overran
		? (whole(env?.KEEL_OVERRUN_POOL_MIB) ?? DEFAULT_OVERRUN_POOL_MIB)
		: (whole(env?.KEEL_POOL_MIB) ?? DEFAULT_CODEC_POOL_MIB);
	return Math.max(configured, mib * 1024 * 1024);
}

/**
 * G25: the translated module's function index of `zend_gc_collect_cycles` (php8.5.elastic-call.wasm,
 * sha1 b8d03b5d, from its export table). An eviction under it means the cycle collector is running in
 * the paged lane, which is the slice 25 failure; the next run's pass criterion is that this never shows.
 */
export const GC_COLLECT_WASM_INDEX = 12137;

/** G25: whether a sampled wasm stack (comma-separated indexes) is inside the cycle collector */
export function collectorOnStack(frames: string): boolean {
	return frames.split(',').includes(String(GC_COLLECT_WASM_INDEX));
}

/** consecutive cut slices with no PHP progress before a paged job escalates, `KEEL_NOPROGRESS_SLICES` */
export const DEFAULT_NOPROGRESS_SLICES = 2;

/** the no-progress limit: a whole number of slices, default {@link DEFAULT_NOPROGRESS_SLICES} */
export function noProgressSlices(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_NOPROGRESS_SLICES) ?? DEFAULT_NOPROGRESS_SLICES;
}

/** rows one rebuild job may write across all its steps and slices before it ends `row-cap`, `KEEL_REBUILD_ROWS` */
export const DEFAULT_REBUILD_ROWS = 200_000;

/** the per-job row cap; a flush of stock Drupal wrote 48,268 rows at 384 frames, so the default clears it */
export function rebuildRowCap(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_REBUILD_ROWS) ?? DEFAULT_REBUILD_ROWS;
}

/**
 * the ceiling an escalated job's frames may reach. 80 MiB holds about 1,170 frames, so about 110
 * pages are identity; 1,536 frames plus those fit the 104 MiB arena with room to spare.
 */
export const ESCALATED_MAX_FRAMES = 1_536;

/** the frame count an escalated job runs on: double the configured count, capped at the arena, never fewer */
export function escalatedFrames(frames: number): number {
	return Math.max(frames, Math.min(frames * 2, ESCALATED_MAX_FRAMES));
}

/** what a cut slice's progress means for its job: the idle count it leaves, and what to do */
export type StallAction = 'continue' | 'escalate' | 'fail';

/**
 * One cut slice's progress verdict. A slice that ran PHP resets the count. Idle slices count up, and
 * at the limit the first time escalates (frames up, the job goes on) and the next idle slice after
 * that fails the job. `escalated` is sticky for the job, so a job escalates at most once.
 */
export function stallVerdict(
	prior: { idle: number; escalated?: true },
	progressed: boolean,
	limit: number
): { idle: number; action: StallAction } {
	if (progressed) return { idle: 0, action: 'continue' };
	const idle = prior.idle + 1;
	if (idle < limit) return { idle, action: 'continue' };
	return { idle, action: prior.escalated ? 'fail' : 'escalate' };
}

/** rebuild jobs in a row that finish with the container still missing before starts stop, `KEEL_REBUILD_RESTARTS` */
export const DEFAULT_REBUILD_RESTARTS = 3;

/** the restart limit: a whole number of jobs, default {@link DEFAULT_REBUILD_RESTARTS} */
export function rebuildRestarts(env: SiteEnv | undefined): number {
	return whole(env?.KEEL_REBUILD_RESTARTS) ?? DEFAULT_REBUILD_RESTARTS;
}

/** the streak after a finished rebuild: it grows while the container is still missing, and a healthy finish clears it */
export function nextRestartStreak(prior: number, containerMissing: boolean): number {
	return containerMissing ? prior + 1 : 0;
}

/** whether the streak has reached the limit, so no new rebuild job may start */
export function restartLoop(streak: number, limit: number): boolean {
	return streak >= limit;
}
