/** one fixture as the daily planner sees it */
export type Candidate = {
	id: string;
	/** the date of its latest run, `YYYY-MM-DD`; absent when it has never run */
	lastRun?: string;
	/** whether that run passed every row; a first failure is retried first */
	lastPassed?: boolean;
	/** how many of its newest runs in a row failed; a repeated failure rotates like any other */
	failedRuns?: number;
	/** the rows one deployed run is expected to write */
	cost: number;
	/** 1 demoted, 2 not yet certified (the default), 3 certified with a newer upstream commit */
	tier?: 1 | 2 | 3;
	/** the committer date of the upstream HEAD, the tiebreak between two runs of the same age: newest first */
	pushedAt?: string;
	/** runs on the paid account only, so its rows do not count against the free day */
	paid?: boolean;
};

/** days the whole pool is covered within, unless the workflow input says otherwise */
export const WINDOW_DAYS = 7;

/** how many runs a day holds for a pool of `n`: at least four, and the window covers the pool */
export const runsPerDay = (n: number, windowDays = WINDOW_DAYS): number =>
	Math.max(4, Math.ceil(n / windowDays));

/** days until every fixture in a pool of `n` has run once, never more than the window */
export const rotationPeriodDays = (n: number, windowDays = WINDOW_DAYS): number =>
	n <= 0 ? 0 : Math.min(windowDays, n / runsPerDay(n, windowDays));

/** what one day's plan decided, and whether the budget cut it below the pool's cap */
export type DayPlan = { ids: string[]; cap: number; loweredByBudget: boolean };

/**
 * The fixtures one day's run certifies, by tier: demoted fixtures, then not-yet-certified ones, then
 * certified ones with a newer upstream commit. Within a tier, one that failed once goes first so it is
 * retried the next day, then one never run, then the least recently run, then the newest push. Every
 * candidate gets one run before any gets a second, and spare slots up to `runsPerDay` go round the
 * same order again, so an id can appear more than once. A fixture that failed twice in a row is a
 * defect and not a blip, so it goes back to rotating by its last run. Ordering by push alone let the
 * two most often pushed upstreams take both slots every day and starve the rest. The row budget can
 * lower the count, and the plan then says so; the first pick is always taken so nothing starves.
 */
export function planDay(
	candidates: readonly Candidate[],
	budget: number,
	windowDays = WINDOW_DAYS
): DayPlan {
	const cap = candidates.length === 0 ? 0 : runsPerDay(candidates.length, windowDays);
	const retry = (c: Candidate) => c.lastPassed === false && (c.failedRuns ?? 1) <= 1;
	const rank = (c: Candidate) => (c.lastRun === undefined ? 1 : retry(c) ? 0 : 2);
	const tierOf = (c: Candidate) => c.tier ?? 2;
	const newerPushFirst = (a: Candidate, b: Candidate) => {
		if (a.pushedAt === b.pushedAt) return 0;
		if (a.pushedAt === undefined) return 1;
		if (b.pushedAt === undefined) return -1;
		return b.pushedAt.localeCompare(a.pushedAt);
	};
	const order = [...candidates].sort(
		(a, b) =>
			tierOf(a) - tierOf(b) ||
			rank(a) - rank(b) ||
			Date.parse(a.lastRun ?? '1970-01-01') - Date.parse(b.lastRun ?? '1970-01-01') ||
			newerPushFirst(a, b) ||
			a.id.localeCompare(b.id)
	);
	const ids: string[] = [];
	let spent = 0;
	for (let added = true; added && ids.length < cap;) {
		added = false;
		for (const c of order) {
			if (ids.length >= cap) break;
			const rows = c.paid ? 0 : c.cost;
			if (ids.length > 0 && spent + rows > budget) continue;
			ids.push(c.id);
			spent += rows;
			added = true;
		}
	}
	return { ids, cap, loweredByBudget: ids.length < cap };
}

/** what sizes a day: the free row bound, the share held back, and what one run is expected to write */
export type RotationConfig = {
	rowsPerDay: number;
	reserve: number;
	margin: number;
	baseRows: number;
	defaultDelivery: number;
	delivery: Record<string, number>;
};

/** the rows a day's certification may spend, after the reserve */
export const dayBudget = (cfg: RotationConfig): number => cfg.rowsPerDay * (1 - cfg.reserve);

/** the rows one deployed run of a fixture is expected to write, with the safety margin */
export const runCost = (cfg: RotationConfig, id: string): number =>
	Math.ceil((cfg.baseRows + (cfg.delivery[id] ?? cfg.defaultDelivery)) * cfg.margin);
