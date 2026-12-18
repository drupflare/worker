/**
 * What certification costs: rows on the free account, the overflow onto the paid one, and what the
 * paid plan's included allowance covers.
 *
 *   bun scripts/e2e/certify-cost.ts
 *   bun scripts/e2e/certify-cost.ts --stat=p90 --paid-only=farmos --included-used=30000000
 *   bun scripts/e2e/certify-cost.ts --history=history.json --since=2026-12-11 --json
 *
 * It reads the published run history, takes the rows each fixture wrote per run on each plan, packs
 * one rotation onto days the way the planner does, and fills each day's free quota in listed order. A
 * run that does not fit the quota is rerun on paid, as the workflow's fallback does. Only rows are
 * priced, because the history records neither duration nor requests.
 * @module
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DAILY_ROWS_QUOTA } from '../../src/ops/meters/auth-budget';
import { DURABLE_OBJECTS } from '../economics/rates';
import type { CertRecord } from './certification';
import { rotationPeriodDays, runCost, runsPerDay, type RotationConfig } from './rotation';

const ROOT = join(import.meta.dirname, '..', '..');
const HISTORY_URL = 'https://cdn.drupflare.com/certified/history.json';

/** days in an average month, so a monthly figure and a yearly one agree */
export const DAYS_PER_MONTH = 365.25 / 12;

/** a record with fewer rows than this is a run that never deployed, not a measurement */
const MIN_ROWS = 1000;

export type Stat = 'median' | 'p90' | 'max' | 'model';

export type CostConfig = RotationConfig & { fixtures: string[]; paidFixtures?: string[] };

/** the rows one run of a fixture writes on each plan, and where the figure came from */
export type RunCost = {
	fixture: string;
	free: number;
	paid: number;
	freeRuns: number;
	paidRuns: number;
	source: 'measured' | 'borrowed' | 'model';
	/** the planner's own figure for the fixture, for comparison */
	model: number;
	/** a free run hit the daily quota, so its rows understate what the run needs */
	capped: boolean;
};

/** one day of a rotation: which runs fit the free quota and which went to paid */
export type Day = {
	free: string[];
	paid: string[];
	/** the runs that did not fit the free quota and reran on paid */
	overflow: string[];
	/** the runs that did not fit and had no paid fallback */
	failed: string[];
	freeRows: number;
	paidRows: number;
};

export type Plan = { periodDays: number; days: Day[] };

export type Bill = {
	period: 'day' | 'month' | 'year';
	freeRows: number;
	paidRows: number;
	/** paid rows the included allowance absorbs */
	coveredRows: number;
	billedRows: number;
	usd: number;
};

const percentile = (values: number[], p: number): number => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
};

const statOf = (values: number[], stat: Exclude<Stat, 'model'>): number =>
	stat === 'median'
		? percentile(values, 0.5)
		: stat === 'p90'
			? percentile(values, 0.9)
			: Math.max(...values);

/**
 * The rows each fixture writes per run on each plan, from the records since `since`.
 *
 * `rowsToday` is the site's in-memory counter, which clears when the object resets, so a figure is a
 * lower bound. A plan with fewer than `minRuns` measured runs borrows the other plan's figure, and a
 * fixture with neither uses the planner's model.
 */
export function measure(
	history: readonly CertRecord[],
	cfg: CostConfig,
	opts: { since: string; stat: Stat; minRuns?: number; quota?: number }
): RunCost[] {
	const minRuns = opts.minRuns ?? 2;
	const quota = opts.quota ?? DAILY_ROWS_QUOTA;
	return cfg.fixtures.map((fixture) => {
		const model = runCost(cfg, fixture);
		const rowsOn = (plan: string) =>
			history.filter(
				(r) =>
					r.fixture === fixture &&
					r.plan === plan &&
					!r.experiment &&
					r.date >= opts.since &&
					(r.meters?.rowsToday ?? 0) >= MIN_ROWS
			);
		const free = rowsOn('free');
		const paid = rowsOn('paid');
		const pick = (runs: CertRecord[]) =>
			opts.stat !== 'model' && runs.length >= minRuns
				? statOf(
						runs.map((r) => r.meters!.rowsToday),
						opts.stat
					)
				: undefined;
		const f = pick(free);
		const p = pick(paid);
		const capped = free.some(
			(r) => r.limited !== undefined || r.meters!.rowsToday >= 0.9 * quota
		);
		const source =
			f !== undefined && p !== undefined ? 'measured' : (f ?? p) ? 'borrowed' : 'model';
		return {
			fixture,
			free: Math.round(f ?? p ?? model),
			paid: Math.round(p ?? f ?? model),
			freeRuns: free.length,
			paidRuns: paid.length,
			source: opts.stat === 'model' ? 'model' : source,
			model,
			capped
		};
	});
}

/**
 * One rotation packed onto days.
 *
 * Each fixture runs once per rotation, `runsPerDay` to a day, heaviest first onto the lightest day.
 * Within a day the runs fill the free quota in listed order. The first that does not fit spends what is
 * left of the quota and reruns on paid; so does every later one. A fixture in `paidOnly` never touches
 * the free account.
 */
export function planCycle(
	costs: readonly RunCost[],
	opts: { window: number; quota: number; paidOnly: ReadonlySet<string>; fallback: boolean }
): Plan {
	const n = costs.length;
	const perDay = runsPerDay(n, opts.window);
	const periodDays = Math.max(1, Math.ceil(rotationPeriodDays(n, opts.window)));
	const buckets: RunCost[][] = Array.from({ length: periodDays }, () => []);
	const load = (day: RunCost[]) =>
		day.reduce((sum, c) => sum + (opts.paidOnly.has(c.fixture) ? 0 : c.free), 0);
	const heaviest = [...costs].sort(
		(a, b) => b.free - a.free || a.fixture.localeCompare(b.fixture)
	);
	for (const c of heaviest) {
		const open = buckets.filter((b) => b.length < perDay);
		const target = (open.length ? open : buckets).reduce((a, b) => (load(b) < load(a) ? b : a));
		target.push(c);
	}
	const order = new Map(costs.map((c, i) => [c.fixture, i]));
	const days = buckets.map((bucket): Day => {
		const day: Day = { free: [], paid: [], overflow: [], failed: [], freeRows: 0, paidRows: 0 };
		let used = 0;
		for (const c of [...bucket].sort((a, b) => order.get(a.fixture)! - order.get(b.fixture)!)) {
			if (opts.paidOnly.has(c.fixture)) {
				day.paid.push(c.fixture);
				day.paidRows += c.paid;
			} else if (used + c.free <= opts.quota) {
				day.free.push(c.fixture);
				used += c.free;
			} else {
				used = opts.quota;
				if (opts.fallback) {
					day.overflow.push(c.fixture);
					day.paid.push(c.fixture);
					day.paidRows += c.paid;
				} else {
					day.failed.push(c.fixture);
				}
			}
		}
		day.freeRows = used;
		return day;
	});
	return { periodDays, days };
}

/** the average of a rotation's days */
export function perDay(plan: Plan): { freeRows: number; paidRows: number; paidRuns: number } {
	const n = plan.days.length;
	const sum = (f: (d: Day) => number) => plan.days.reduce((a, d) => a + f(d), 0) / n;
	return {
		freeRows: sum((d) => d.freeRows),
		paidRows: sum((d) => d.paidRows),
		paidRuns: sum((d) => d.paid.length)
	};
}

/**
 * The paid bill for a rotation's average day, projected to a day, a month and a year.
 *
 * The included allowance is monthly and account-wide, so `includedUsed` is what the account's other
 * workloads already take of it. Rows bill rounded up to the million, as the price page states.
 */
export function bill(
	avg: { freeRows: number; paidRows: number },
	opts: { includedUsed?: number } = {}
): Bill[] {
	const monthRows = avg.paidRows * DAYS_PER_MONTH;
	const included = Math.max(0, DURABLE_OBJECTS.rowsWrittenIncluded - (opts.includedUsed ?? 0));
	const covered = Math.min(monthRows, included);
	const billed = monthRows - covered;
	const monthUsd = Math.ceil(billed / 1e6) * DURABLE_OBJECTS.usdPerMillionRowsWritten;
	const at = (period: Bill['period'], scale: number): Bill => ({
		period,
		freeRows: avg.freeRows * scale,
		paidRows: avg.paidRows * scale,
		coveredRows: covered * (scale / DAYS_PER_MONTH),
		billedRows: billed * (scale / DAYS_PER_MONTH),
		usd: monthUsd * (scale / DAYS_PER_MONTH)
	});
	return [at('day', 1), at('month', DAYS_PER_MONTH), at('year', 365.25)];
}

/** what the history says the schedule spent, per plan, over the last `days` days it covers */
export function observed(
	history: readonly CertRecord[],
	days: number
): { days: number; from: string; free: number; paid: number; runs: number } {
	const latest = history.reduce((a, r) => (r.date > a ? r.date : a), '');
	const from = new Date(Date.parse(latest) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
	const within = history.filter((r) => r.date >= from && !r.experiment);
	const rows = (plan: string) =>
		within.filter((r) => r.plan === plan).reduce((a, r) => a + (r.meters?.rowsToday ?? 0), 0);
	return {
		days,
		from,
		free: rows('free') / days,
		paid: rows('paid') / days,
		runs: within.length
	};
}

export type Report = {
	costs: RunCost[];
	plan: Plan;
	avg: { freeRows: number; paidRows: number; paidRuns: number };
	bills: Bill[];
	observed: ReturnType<typeof observed>;
	options: Record<string, unknown>;
};

/** the whole calculation, from a history and a config */
export function report(
	history: readonly CertRecord[],
	cfg: CostConfig,
	o: {
		since?: string;
		stat?: Stat;
		window?: number;
		quota?: number;
		paidOnly?: string[];
		fallback?: boolean;
		includedUsed?: number;
		observedDays?: number;
	} = {}
): Report {
	const latest = history.reduce((a, r) => (r.date > a ? r.date : a), '1970-01-01');
	const since =
		o.since ?? new Date(Date.parse(latest) - 14 * 86_400_000).toISOString().slice(0, 10);
	const stat = o.stat ?? 'median';
	const quota = o.quota ?? DAILY_ROWS_QUOTA;
	const costs = measure(history, cfg, { since, stat, quota });
	const plan = planCycle(costs, {
		window: o.window ?? 7,
		quota,
		paidOnly: new Set(o.paidOnly ?? cfg.paidFixtures ?? []),
		fallback: o.fallback ?? true
	});
	const avg = perDay(plan);
	return {
		costs,
		plan,
		avg,
		bills: bill(avg, o.includedUsed === undefined ? {} : { includedUsed: o.includedUsed }),
		observed: observed(history, o.observedDays ?? 14),
		options: { since, stat, window: o.window ?? 7, quota, includedUsed: o.includedUsed ?? 0 }
	};
}

const n0 = (n: number) => Math.round(n).toLocaleString('en-US');
const usd = (n: number) => `$${n.toFixed(2)}`;

/** the report as the text the command prints */
export function renderReport(r: Report): string {
	const lines: string[] = [];
	lines.push(
		`rows per run (${r.options['stat']} of runs since ${r.options['since']}; a lower bound, the counter clears on a reset)`
	);
	lines.push(
		'fixture'.padEnd(22) +
			'free'.padStart(9) +
			'paid'.padStart(9) +
			'model'.padStart(9) +
			'  source'
	);
	for (const c of r.costs)
		lines.push(
			c.fixture.padEnd(22) +
				n0(c.free).padStart(9) +
				n0(c.paid).padStart(9) +
				n0(c.model).padStart(9) +
				`  ${c.source} (${c.freeRuns} free, ${c.paidRuns} paid)${c.capped ? ', free run hit the quota' : ''}`
		);
	lines.push(
		'',
		`one rotation: ${r.plan.periodDays} days, free quota ${n0(Number(r.options['quota']))} rows a day`
	);
	r.plan.days.forEach((d, i) =>
		lines.push(
			`day ${i + 1}: free ${d.free.join(', ') || '-'} (${n0(d.freeRows)} rows)` +
				(d.paid.length ? `; paid ${d.paid.join(', ')} (${n0(d.paidRows)} rows)` : '') +
				(d.overflow.length ? `; overflow ${d.overflow.join(', ')}` : '') +
				(d.failed.length ? `; failed for want of quota ${d.failed.join(', ')}` : '')
		)
	);
	lines.push(
		'',
		'projection'.padEnd(12) +
			'free rows'.padStart(14) +
			'paid rows'.padStart(14) +
			'covered'.padStart(14) +
			'billed'.padStart(14) +
			'cost'.padStart(10)
	);
	for (const b of r.bills)
		lines.push(
			b.period.padEnd(12) +
				n0(b.freeRows).padStart(14) +
				n0(b.paidRows).padStart(14) +
				n0(b.coveredRows).padStart(14) +
				n0(b.billedRows).padStart(14) +
				usd(b.usd).padStart(10)
		);
	lines.push(
		'',
		`observed, last ${r.observed.days} days from ${r.observed.from}: free ${n0(r.observed.free)} rows a day, paid ${n0(r.observed.paid)} rows a day over ${r.observed.runs} runs`
	);
	return lines.join('\n');
}

function flag(args: string[], name: string): string | undefined {
	return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function load(path: string): Promise<CertRecord[]> {
	if (/^https?:/.test(path)) {
		const res = await fetch(path);
		if (!res.ok) throw new Error(`${path} answered ${res.status}`);
		return (await res.json()) as CertRecord[];
	}
	return JSON.parse(readFileSync(path, 'utf8')) as CertRecord[];
}

async function main(args: string[]): Promise<void> {
	const stat = (flag(args, 'stat') ?? 'median') as Stat;
	if (!['median', 'p90', 'max', 'model'].includes(stat))
		throw new Error(`--stat expects median, p90, max or model, got ${stat}`);
	const cfg = parse(
		readFileSync(flag(args, 'config') ?? join(ROOT, 'config', 'corpus-certify.yml'), 'utf8')
	) as CostConfig;
	const history = await load(flag(args, 'history') ?? HISTORY_URL);
	const num = (name: string) =>
		flag(args, name) === undefined ? undefined : Number(flag(args, name));
	const result = report(history, cfg, {
		...(flag(args, 'since') ? { since: flag(args, 'since')! } : {}),
		stat,
		...(num('window') !== undefined ? { window: num('window')! } : {}),
		...(num('free-quota') !== undefined ? { quota: num('free-quota')! } : {}),
		...(flag(args, 'paid-only') !== undefined
			? { paidOnly: flag(args, 'paid-only')!.split(',').filter(Boolean) }
			: {}),
		fallback: !args.includes('--no-fallback'),
		...(num('included-used') !== undefined ? { includedUsed: num('included-used')! } : {}),
		...(num('observed-days') !== undefined ? { observedDays: num('observed-days')! } : {})
	});
	console.log(
		args.includes('--json') ? JSON.stringify(result, null, '\t') : renderReport(result)
	);
}

if (import.meta.main) await main(process.argv.slice(2));
