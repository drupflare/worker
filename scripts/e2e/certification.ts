import { DAILY_ROWS_QUOTA } from '../../src/ops/meters/auth-budget';
import { classifyLimit } from '../../src/ops/meters/platform-limits';
import type { Upstream } from './upstream';

/** one capability row as a lane records it */
export type CertRow = { state: string; note?: string };

/** one 5xx answer as a record keeps it; the lane's `ServerError` with the same fields */
export type CertServerError = {
	path: string;
	status: number;
	growthRefused: boolean;
	reset: boolean;
	rolledBack?: string;
	objectResetHeader?: boolean;
	headers?: Record<string, string>;
	body?: string;
};

/** what one scheduled run of one fixture leaves behind; the schema names no CMS-specific field */
export type CertRecord = {
	cms: string;
	fixture: string;
	/** the commit the fixture is pinned to in `config/corpus.yml` */
	sha: string;
	/** the worker release the deployed site ran, or `unreleased` for a tree build */
	release: string;
	/** the Cloudflare plan of the account the throwaway ran on */
	plan: string;
	rows: Record<string, CertRow>;
	/** the run's date, `YYYY-MM-DD` */
	date: string;
	/** when the run finished, an ISO 8601 timestamp in UTC */
	at?: string;
	/** `schedule` or `dispatch`, kept for the record */
	trigger: string;
	/** the CI run that produced it */
	run: string;
	/** what the native install skipped or went past: patches that did not apply and advisories ignored */
	skipped?: { patches: string[]; advisories: string[]; relaxed: string[]; changed: string[] };
	/** set on a diagnostic run (a worker var changed on purpose); such a record never counts toward Certified */
	experiment?: string;
	/** the commit and diff digest of the tree the run was built from, when it ran from a clone */
	build?: string;
	/** the CPU ceiling the platform held for the deployed script, when one was asked for */
	limits?: { cpuMs: number };
	/** what the site reported spending in the run, read before teardown */
	/** memory and governor readings taken after the update and cache rebuild rows */
	snapshots?: { after: string; stats: Record<string, unknown> }[];
	/** the answers the front worker repeated, with their x-cfw-retried and x-cfw-effects headers, 200 included */
	repeats?: { path: string; status: number; headers: Record<string, string> }[];
	/** the first 40 5xx answers the lane saw, with their x-cfw-* headers and a 200 character body prefix; absent when there were none */
	serverErrors?: CertServerError[];
	meters?: {
		rowsToday: number;
		/** the durable growth refusal log and the isolate's byte counts, read before teardown */
		growthRefusalLog?: Record<string, unknown>[];
		isolateBytes?: Record<string, unknown>;
		/** the durable fresh-first record: how many drops and the last one, as `/serve-stats` reports it */
		freshFirst?: Record<string, unknown>;
		/** what the growth governor refused or governed, with its last refusal's numbers, when it acted */
		growth?: {
			refusals: number;
			governedRuns: number;
			lastGoverned: Record<string, unknown> | null;
		};
	};
	/** the anachron commit or version when one was loaded */
	anachron?: string;
	/** the free-plan limit a failing run hit, when it hit one the paid plan raises */
	limited?: string;
};

/** the limit classes the paid plan raises; a memory kill is the same on both, so it is not one */
const PAID_RAISES = new Set(['subrequest-limit', 'time-limit']);

/**
 * The free-plan limit a record failed on, or undefined when its failures are not a free limit.
 * A subrequest or CPU limit named in a failing row's note counts, and so does a site the daily row
 * quota put into read-only. A memory limit does not: paid has the same isolate memory, so a
 * second run there would fail the same way and spend the account for nothing.
 */
export function freeLimitCause(record: CertRecord, rows: readonly string[]): string | undefined {
	if (record.plan !== 'free') return undefined;
	const failing = failingRows(record, rows);
	if (failing.length === 0) return undefined;
	for (const row of failing) {
		const note = record.rows[row]?.note ?? '';
		const kind = classifyLimit(note);
		if (PAID_RAISES.has(kind)) return kind;
		if (/read-only until its daily quota/i.test(note)) return 'daily-quota';
	}
	return (record.meters?.rowsToday ?? 0) >= DAILY_ROWS_QUOTA ? 'daily-quota' : undefined;
}

/** what the published status file says about one fixture */
export type CertStatus = {
	cms: string;
	state: 'certified' | 'deployed' | 'none';
	sha: string;
	release: string;
	plan: string;
	date: string;
	/** the date of the latest passing run; no longer a lapse date, kept for older readers */
	expires: string;
	/** when the latest run finished, an ISO 8601 timestamp in UTC */
	at: string;
	/** whether the latest run was started by hand or by the schedule */
	source: 'manual' | 'scheduled';
	/** how many runs in a row, newest first, passed every row */
	streak: number;
	anachron?: string;
	/** rows that did not pass in the latest run */
	failing: string[];
	/** the upstream HEAD at aggregation; absent in a status written before the upstream fields existed */
	head?: string;
	/** the default branch name, when HEAD is on one */
	branch?: string;
	/** the latest stable release tag and the commit it names */
	tag?: string;
	tag_commit?: string;
	/** the newest commit that held Certified; equals `head` while HEAD is certified */
	last_certified_by?: string;
	/** when the run that certified `last_certified_by` finished, `YYYY-MM-DD` */
	last_certified_date?: string;
	/** the day HEAD was first seen past `last_certified_by`; the website's grace period starts here */
	moved_at?: string;
};

/** the published status file */
export type StatusFile = {
	generated: string;
	intervalDays: number;
	fixtures: Record<string, CertStatus>;
};

/** consecutive passing scheduled runs a fixture needs to be Certified */
export const REQUIRED_STREAK = 3;

/** the newest runs a Certified fixture is held to */
export const KEEP_WINDOW = 4;

/** passing runs the newest `KEEP_WINDOW` must hold for a fixture to stay Certified */
export const KEEP_PASSES = 3;

/**
 * Whether a fixture that has earned Certified still holds it: at least `KEEP_PASSES` of its newest
 * `KEEP_WINDOW` runs passed every row and the newest run passed. Three of four leaves room for one
 * failed run only, so a row that failed twice in the window never holds: a defect repeats on its row,
 * a blip does not.
 */
export function holds(window: readonly CertRecord[], rows: readonly string[]): boolean {
	const last = window.at(-1);
	if (!last || !recordPassed(last, rows)) return false;
	return (
		window.filter((r) => recordPassed(r, rows)).length >= Math.min(KEEP_PASSES, window.length)
	);
}

/** scheduled runs kept per fixture in the history file */
export const HISTORY_PER_FIXTURE = 30;

const PASSING = new Set(['inline', 'parked', 'degraded']);
const DAY_MS = 86_400_000;

/**
 * the rows a fixture is judged on: the corpus list plus the rows the fixture adds, minus the rows its
 * `not_verifiable` exempts
 */
export function rowsFor(
	rows: readonly string[],
	repo: { not_verifiable?: Record<string, string>; rows?: readonly string[] }
): string[] {
	const exempt = repo.not_verifiable ?? {};
	const listed = [...new Set([...rows, ...(repo.rows ?? [])])];
	return listed.filter((row) => !Object.hasOwn(exempt, row));
}

/** throws when a fixture exempts a row the corpus does not list, an empty reason, or every row */
export function checkNotVerifiable(corpus: {
	rows: readonly string[];
	repos: readonly { id: string; not_verifiable?: Record<string, string> }[];
}): void {
	for (const repo of corpus.repos) {
		if (rowsFor(corpus.rows, repo).length === 0)
			throw new Error(
				`${repo.id}: not_verifiable exempts every row, so there is no list to judge`
			);
		for (const [row, reason] of Object.entries(repo.not_verifiable ?? {})) {
			if (!corpus.rows.includes(row))
				throw new Error(
					`${repo.id}: not_verifiable names "${row}", which the corpus does not list`
				);
			if (typeof reason !== 'string' || reason.trim() === '')
				throw new Error(`${repo.id}: not_verifiable "${row}" needs a reason`);
		}
	}
}

/** the rows of a record that did not pass, counting a row the corpus lists but the run lacks */
export function failingRows(record: CertRecord, rows: readonly string[]): string[] {
	return rows.filter((row) => !PASSING.has(record.rows[row]?.state ?? 'unknown'));
}

/** whether a record passed every row the corpus lists */
export const recordPassed = (record: CertRecord, rows: readonly string[]): boolean =>
	failingRows(record, rows).length === 0;

/** a date plus a number of days, as `YYYY-MM-DD` */
export function addDays(date: string, days: number): string {
	return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Applies the Certified rule to one fixture's history.
 *
 * A fixture earns Certified the first time it has three consecutive deployed runs on one plan, at one
 * commit, that passed every row. After that it keeps Certified while at least three of its newest four
 * runs passed and the newest run passed (see `holds`). A blip therefore shows Deployed until the next
 * pass brings the window back, and a failure that repeats does not come back until it leaves the
 * window. The runs of every commit form one sequence, so a new commit neither resets the streak nor
 * drops Certified; the status then names the newest passing run's commit in `last_certified_by`. A
 * fixture that ever passed is Deployed, and one that never did has no state. The plan reported is the
 * cheapest on which the fixture is Certified, free before paid; a pass on one plan is not evidence on
 * another.
 */
export function certificationState(history: readonly CertRecord[], opts: JudgeOptions): CertStatus {
	return judgeFixture(history, opts).status;
}

/** the judgement of one fixture, and whether it ever earned Certified on any plan */
function judgeFixture(
	history: readonly CertRecord[],
	opts: JudgeOptions
): { status: CertStatus; earned: boolean } {
	const free = stateOn(history, opts, 'free');
	const paid = stateOn(history, opts, 'paid');
	const earned = free.earned || paid.earned;
	if (free.status.state === 'certified') return { status: free.status, earned };
	if (paid.status.state === 'certified') return { status: paid.status, earned };
	const pick =
		free.status.state === 'none' && paid.status.state !== 'none' ? paid.status : free.status;
	return { status: pick, earned };
}

/**
 * Where a fixture stands for selection: `demoted` when it earned Certified and no longer holds it,
 * `new` when it never did, `moved` when it holds Certified but its newest run is not at `head`, and
 * `current` when it holds Certified at `head`.
 */
export function standingOf(
	history: readonly CertRecord[],
	opts: Omit<JudgeOptions, 'sha'>,
	head: string
): Standing {
	const { status, earned } = judgeFixture(history, opts);
	if (status.state === 'certified') return status.sha === head ? 'current' : 'moved';
	return earned ? 'demoted' : 'new';
}

/** where a fixture stands for selection; `current` is never picked */
export type Standing = 'demoted' | 'new' | 'moved' | 'current';

/** what a judgement needs besides the history */
export type JudgeOptions = {
	fixture: string;
	rows: readonly string[];
	now: string;
	/** the rotation period in days, which the status file states */
	intervalDays: number;
};

/**
 * The rule on one plan over every commit the fixture ran at. The runs replay oldest first as one
 * sequence, so a change of commit neither resets the streak nor drops Certified.
 */
function stateOn(
	history: readonly CertRecord[],
	opts: JudgeOptions,
	plan: string
): { status: CertStatus; earned: boolean } {
	const own = history
		.filter((r) => r.fixture === opts.fixture && r.plan === plan && !r.experiment)
		.sort((a, b) => whenOf(a) - whenOf(b));
	const latest = own.at(-1);
	if (!latest) {
		return {
			status: {
				cms: 'drupal',
				state: 'none',
				sha: '',
				release: '',
				plan,
				date: '',
				at: '',
				source: 'manual',
				expires: '',
				streak: 0,
				failing: []
			},
			earned: false
		};
	}
	let streak = 0;
	let earned = false;
	let lastPass: string | undefined;
	let lastEarned: CertRecord | undefined;
	for (const r of own) {
		if (recordPassed(r, opts.rows)) {
			streak++;
			lastPass = r.date;
			if (streak >= REQUIRED_STREAK) earned = true;
			if (earned) lastEarned = r;
		} else {
			streak = 0;
		}
	}
	const certified = earned && holds(own.slice(-KEEP_WINDOW), opts.rows);
	const state = certified ? 'certified' : lastPass !== undefined ? 'deployed' : 'none';
	return {
		status: {
			cms: latest.cms,
			state,
			sha: latest.sha,
			release: latest.release,
			plan: latest.plan,
			date: latest.date,
			at: latest.at ?? `${latest.date}T00:00:00Z`,
			source: latest.trigger === 'schedule' ? 'scheduled' : 'manual',
			expires: lastPass ?? '',
			streak,
			...(latest.anachron ? { anachron: latest.anachron } : {}),
			failing: failingRows(latest, opts.rows),
			...(lastEarned
				? { last_certified_by: lastEarned.sha, last_certified_date: lastEarned.date }
				: {})
		},
		earned
	};
}

/** when a run finished, falling back to its date, so runs on one day keep their order */
const whenOf = (r: CertRecord): number => Date.parse(r.at ?? r.date);

/** adds records to a history and keeps the newest `HISTORY_PER_FIXTURE` per fixture */
export function appendRecords(
	history: readonly CertRecord[],
	added: readonly CertRecord[]
): CertRecord[] {
	const all = [...history, ...added].sort((a, b) => whenOf(b) - whenOf(a));
	const seen = new Map<string, number>();
	return all.filter((r) => {
		const n = (seen.get(r.fixture) ?? 0) + 1;
		seen.set(r.fixture, n);
		return n <= HISTORY_PER_FIXTURE;
	});
}

/** the status file for every fixture that has a record, with the upstream HEAD when one is given */
export function statusFile(
	history: readonly CertRecord[],
	corpus: {
		rows: readonly string[];
		repos: readonly { id: string; not_verifiable?: Record<string, string> }[];
	},
	now: string,
	intervalDays: number,
	upstream?: Record<string, Upstream>,
	previous?: StatusFile
): StatusFile {
	const fixtures: Record<string, CertStatus> = {};
	for (const repo of corpus.repos) {
		if (!history.some((r) => r.fixture === repo.id)) continue;
		const judged = certificationState(history, {
			fixture: repo.id,
			rows: rowsFor(corpus.rows, repo),
			now,
			intervalDays
		});
		const up = upstream?.[repo.id];
		const status = up ? withUpstream(judged, up) : judged;
		const by = status.last_certified_by;
		if (by !== undefined && status.head !== undefined && by !== status.head) {
			const before = previous?.fixtures[repo.id];
			// the first day it was seen past this certification; a newer certification restarts it
			const seen = before?.last_certified_by === by ? before.moved_at : undefined;
			status.moved_at = seen ?? up?.pushed_at?.slice(0, 10) ?? now;
		}
		fixtures[repo.id] = status;
	}
	return { generated: now, intervalDays, fixtures };
}

/** a judgement with the upstream HEAD, branch and release tag it was made against */
export function withUpstream(status: CertStatus, up: Upstream): CertStatus {
	return {
		...status,
		head: up.head,
		...(up.branch ? { branch: up.branch } : {}),
		...(up.tag ? { tag: up.tag, tag_commit: up.tag_commit } : {})
	};
}
