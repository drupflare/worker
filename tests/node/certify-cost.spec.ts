import { describe, expect, it } from 'vitest';
import type { CertRecord } from '../../scripts/e2e/certification';
import {
	bill,
	DAYS_PER_MONTH,
	measure,
	observed,
	perDay,
	planCycle,
	renderReport,
	report,
	type CostConfig,
	type RunCost
} from '../../scripts/e2e/certify-cost';

const cfg: CostConfig = {
	rowsPerDay: 100_000,
	reserve: 0.3,
	margin: 1.25,
	baseRows: 12_000,
	defaultDelivery: 8_000,
	delivery: {},
	fixtures: ['a', 'b', 'c', 'd']
};

const rec = (fixture: string, plan: string, rows: number, date: string, extra = {}): CertRecord =>
	({
		cms: 'drupal',
		fixture,
		sha: 'x',
		release: 'r',
		plan,
		rows: {},
		date,
		trigger: 'schedule',
		run: 'github:1',
		meters: { rowsToday: rows },
		...extra
	}) as CertRecord;

const cost = (fixture: string, free: number, paid = free): RunCost => ({
	fixture,
	free,
	paid,
	freeRuns: 2,
	paidRuns: 2,
	source: 'measured',
	model: free,
	capped: false
});

describe('rows per run', () => {
	const history = [
		rec('a', 'free', 40_000, '2026-12-12'),
		rec('a', 'free', 60_000, '2026-12-13'),
		rec('a', 'free', 80_000, '2026-12-14'),
		rec('a', 'free', 1_000_000, '2026-11-01'),
		rec('a', 'paid', 100_000, '2026-12-14'),
		rec('a', 'paid', 120_000, '2026-12-15'),
		rec('b', 'free', 30_000, '2026-12-13'),
		rec('b', 'free', 50_000, '2026-12-14'),
		rec('c', 'free', 0, '2026-12-14'),
		rec('c', 'free', 500, '2026-12-15'),
		rec('d', 'paid', 70_000, '2026-12-14', { experiment: 'trace' }),
		rec('d', 'paid', 90_000, '2026-12-15', { experiment: 'trace' })
	];
	const by = (stat: 'median' | 'p90' | 'max' | 'model') =>
		Object.fromEntries(
			measure(history, cfg, { since: '2026-12-01', stat }).map((c) => [c.fixture, c])
		);

	it('takes the median of the runs since the date, ignoring older runs', () => {
		const a = by('median')['a']!;
		expect(a.free).toBe(60_000);
		expect(a.freeRuns).toBe(3);
		expect(a.paid).toBe(100_000);
		expect(a.source).toBe('measured');
	});

	it('reads p90 and max from the same runs', () => {
		expect(by('p90')['a']!.free).toBe(80_000);
		expect(by('max')['a']!.free).toBe(80_000);
	});

	it('borrows the other plan when one has too few runs', () => {
		const b = by('median')['b']!;
		expect(b.free).toBe(30_000);
		expect(b.paid).toBe(30_000);
		expect(b.source).toBe('borrowed');
	});

	it('uses the planner model for a fixture with no deployed run or only diagnostic ones', () => {
		for (const id of ['c', 'd']) {
			const c = by('median')[id]!;
			expect(c.source).toBe('model');
			expect(c.free).toBe(c.model);
			expect(c.model).toBe(Math.ceil((12_000 + 8_000) * 1.25));
		}
	});

	it('uses the model for every fixture when asked', () => {
		expect(by('model')['a']!.free).toBe(25_000);
		expect(by('model')['a']!.source).toBe('model');
	});

	it('flags a fixture whose free run reached the quota', () => {
		const capped = measure([rec('a', 'free', 95_000, '2026-12-14')], cfg, {
			since: '2026-12-01',
			stat: 'median',
			minRuns: 1
		});
		expect(capped[0]!.capped).toBe(true);
		expect(by('median')['a']!.capped).toBe(false);
	});
});

describe('one rotation', () => {
	const opts = { window: 7, quota: 100_000, paidOnly: new Set<string>(), fallback: true };

	it('packs a rotation of eight into two days of four runs', () => {
		const plan = planCycle(
			['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => cost(id, 10_000)),
			opts
		);
		expect(plan.periodDays).toBe(2);
		expect(plan.days.map((d) => d.free.length + d.paid.length)).toEqual([4, 4]);
		const all = plan.days.flatMap((d) => [...d.free, ...d.paid]).sort();
		expect(all).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
	});

	it('reruns the runs that do not fit the free quota on paid', () => {
		const plan = planCycle(
			[
				cost('a', 70_000, 90_000),
				cost('b', 60_000, 70_000),
				cost('c', 65_000, 80_000),
				cost('d', 55_000, 60_000)
			],
			opts
		);
		const day = plan.days.find((d) => d.overflow.includes('c'))!;
		expect(day.free).toEqual(['a']);
		expect(day.overflow).toEqual(['b', 'c', 'd']);
		expect(day.freeRows).toBe(100_000);
		expect(day.paidRows).toBe(210_000);
	});

	it('marks a run failed when it does not fit and there is no fallback', () => {
		const plan = planCycle(
			[cost('a', 70_000), cost('b', 60_000), cost('c', 65_000), cost('d', 55_000)],
			{ ...opts, fallback: false }
		);
		const day = plan.days.find((d) => d.failed.includes('c'))!;
		expect(day.failed).toEqual(['b', 'c', 'd']);
		expect(day.paidRows).toBe(0);
	});

	it('keeps a paid-only fixture off the free account', () => {
		const plan = planCycle(
			[cost('a', 95_000, 120_000), cost('b', 10_000), cost('c', 10_000), cost('d', 10_000)],
			{ ...opts, paidOnly: new Set(['a']) }
		);
		const day = plan.days.find((d) => d.paid.includes('a'))!;
		expect(day.overflow).toEqual([]);
		expect(day.paidRows).toBe(120_000);
		expect(plan.days.flatMap((d) => d.free)).not.toContain('a');
	});

	it('averages the days', () => {
		const avg = perDay({
			periodDays: 2,
			days: [
				{ free: [], paid: ['a'], overflow: [], failed: [], freeRows: 100, paidRows: 40 },
				{ free: [], paid: [], overflow: [], failed: [], freeRows: 50, paidRows: 0 }
			]
		});
		expect(avg).toEqual({ freeRows: 75, paidRows: 20, paidRuns: 0.5 });
	});
});

describe('the paid bill', () => {
	it('is free while the paid rows stay inside the included allowance', () => {
		const [day, month, year] = bill({ freeRows: 100_000, paidRows: 100_000 });
		expect(month!.paidRows).toBeCloseTo(100_000 * DAYS_PER_MONTH, 3);
		expect(month!.coveredRows).toBeCloseTo(month!.paidRows, 3);
		expect(month!.billedRows).toBe(0);
		expect(month!.usd).toBe(0);
		expect(day!.usd).toBe(0);
		expect(year!.usd).toBe(0);
	});

	it('bills rows past the allowance, rounded up to the million', () => {
		const [, month, year] = bill({ freeRows: 0, paidRows: 2_000_000 });
		expect(month!.coveredRows).toBe(50_000_000);
		expect(month!.billedRows).toBeCloseTo(2_000_000 * DAYS_PER_MONTH - 50_000_000, 3);
		expect(month!.usd).toBe(Math.ceil(month!.billedRows / 1e6));
		expect(year!.usd).toBeCloseTo(month!.usd * 12, 6);
	});

	it('shrinks the covered share by what the account already uses', () => {
		const alone = bill({ freeRows: 0, paidRows: 1_000_000 })[1]!;
		const busy = bill({ freeRows: 0, paidRows: 1_000_000 }, { includedUsed: 40_000_000 })[1]!;
		expect(alone.billedRows).toBe(0);
		expect(busy.coveredRows).toBe(10_000_000);
		expect(busy.billedRows).toBeCloseTo(1_000_000 * DAYS_PER_MONTH - 10_000_000, 3);
		expect(busy.usd).toBeGreaterThan(0);
	});

	it('bills nothing for an allowance the account has already spent', () => {
		const spent = bill({ freeRows: 0, paidRows: 1_000_000 }, { includedUsed: 60_000_000 })[1]!;
		expect(spent.coveredRows).toBe(0);
		expect(spent.billedRows).toBeCloseTo(spent.paidRows, 3);
	});
});

describe('what the schedule spent', () => {
	it('averages the rows of the last days by plan', () => {
		const history = [
			rec('a', 'free', 70_000, '2026-12-14'),
			rec('b', 'free', 30_000, '2026-12-15'),
			rec('a', 'paid', 20_000, '2026-12-15'),
			rec('a', 'free', 999_999, '2026-12-01')
		];
		const o = observed(history, 2);
		expect(o.from).toBe('2026-12-14');
		expect(o.free).toBe(50_000);
		expect(o.paid).toBe(10_000);
		expect(o.runs).toBe(3);
	});
});

describe('the report', () => {
	const history = [
		rec('a', 'free', 60_000, '2026-12-12'),
		rec('a', 'free', 60_000, '2026-12-13'),
		rec('b', 'free', 30_000, '2026-12-12'),
		rec('b', 'free', 30_000, '2026-12-13')
	];

	it('reads the window from the newest record and prints every section', () => {
		const r = report(history, cfg, { observedDays: 2 });
		expect(r.options['since']).toBe('2026-11-29');
		const text = renderReport(r);
		for (const part of ['rows per run', 'one rotation', 'projection', 'observed'])
			expect(text).toContain(part);
		expect(text).toContain('day 1');
	});

	it('moves a fixture to paid when the option names it', () => {
		const r = report(history, cfg, { paidOnly: ['a'] });
		expect(r.plan.days.flatMap((d) => d.free)).not.toContain('a');
		expect(r.avg.paidRows).toBeGreaterThan(0);
	});
});
