import { describe, expect, it } from 'vitest';
import {
	DAYS_PER_MONTH,
	attributeSpend,
	projectMonth,
	type SiteSpend,
	type SpendLine,
	type SpendReport
} from '../../../../src/ops/meters/cost-attribution';
import { ID_PARTITION_LANES } from '../../../../src/ops/replica/write-forwarding';

/**
 * Why THIS site spent what it spent.
 *
 * The account-level answer already exists; what was missing is the split. Four dimensions draw on
 * the Durable Object request meter alone, so its total cannot say which of them to change.
 *
 * The distinction the whole module turns on: a dimension nothing counts is null, never 0. Renders,
 * alarm firings and outbound fetches were null because their counters covered the wrong window;
 * they are daily counters in the packed meter row now, and an absent input is still null.
 */

const full: SiteSpend = {
	rowsToday: 40_000,
	doRequestsToday: 30_000,
	rendersToday: 120,
	alarmsToday: 1_080,
	fetchesToday: 6,
	storage: 14_000_000,
	imageStyles: 4,
	managedImages: 100
};

const lineFor = (report: SpendReport, id: string): SpendLine => {
	const line = report.lines.find((l) => l.id === id);
	expect(line, `no line with id ${id}`).toBeDefined();
	return line as SpendLine;
};

describe('the local meters', () => {
	it('projects a month over the same 30 days', () => {
		expect(DAYS_PER_MONTH).toBe(30);
	});

	it('gives every dimension a unique id, so a UI can key rows on it', () => {
		const ids = attributeSpend(full).lines.map((l) => l.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('puts the meter that stops working first, matching the threshold table', () => {
		expect(attributeSpend(full).lines[0]?.id).toBe('image-transforms');
	});
});

describe('a site with nothing spent', () => {
	const idle: SiteSpend = {
		rowsToday: 0,
		doRequestsToday: 0,
		storage: 0,
		imageStyles: 0,
		managedImages: 0
	};

	it('reports a real zero as a zero rather than as unknown', () => {
		const report = attributeSpend(idle);
		for (const id of ['rows-written', 'object-hops', 'stored-bytes', 'image-transforms']) {
			expect(lineFor(report, id).quantity, id).toBe(0);
		}
	});

	it('still reports the dimensions nothing counts, so the table is not half a story', () => {
		// the three activity counters are absent from this payload, so they are null rather than 0
		const report = attributeSpend(idle);
		expect(report.counted).toBe(5);
		expect(report.uncounted).toBe(5);
		expect(report.lines).toHaveLength(10);
	});

	it('charges no storage to a pool that does not exist', () => {
		// zero lanes is a measured zero: nothing is configured, so nothing holds a second copy
		const line = lineFor(attributeSpend(idle), 'replica-copies');
		expect(line.quantity).toBe(0);
		expect(line.source).toContain('REPLICA_COUNT is 0');
	});
});

describe('a dimension nothing counts is reported, never zeroed', () => {
	const report = attributeSpend(full);

	it.each([
		['page-views', 'edge cache'],
		['rows-read', 'read-only statements']
	])('%s is null and names why', (id, reason) => {
		const line = lineFor(report, id);
		expect(line.quantity).toBeNull();
		expect(line.status).toBe('unknown');
		expect(line.percentOfAllowance).toBeNull();
		expect(line.source).toContain(reason);
	});

	it.each([
		['renders', 120],
		['warm-alarms', 1_080],
		['outbound-fetches', 6]
	])('%s reports the daily counter', (id, quantity) => {
		const line = lineFor(report, id);
		expect(line.quantity).toBe(quantity);
		expect(line.status).not.toBe('unknown');
		expect(line.source).toContain('today');
	});

	it('stays null on a fully populated payload where no counter exists', () => {
		// every counter this module can read is present here; the two still null are missing a
		// counter rather than missing an input
		expect(report.counted).toBe(8);
		expect(report.uncounted).toBe(2);
	});

	it('does not let serveRequests stand in for the Worker meter', () => {
		// it counts what reached the OBJECT; an edge-cache hit never enters an isolate that could
		// count it, so a figure built from it undercounts by exactly the traffic the cache absorbs
		expect(lineFor(report, 'page-views').source).toContain('lifetime total');
	});

	it('omits the image projection rather than guessing on an unmigrated site', () => {
		const line = lineFor(attributeSpend({ rowsToday: 5 }), 'image-transforms');
		expect(line.quantity).toBeNull();
		expect(line.source).toContain('verified zero');
	});

	it('treats a NaN counter as no counter at all', () => {
		const line = lineFor(attributeSpend({ rowsToday: Number.NaN }), 'rows-written');
		expect(line.quantity).toBeNull();
		expect(line.status).toBe('unknown');
	});
});

describe('several dimensions draw on one meter, which is the whole point', () => {
	it('routes four dimensions at the DO request meter', () => {
		const drawing = attributeSpend(full)
			.lines.filter((l) => l.meter === 'do-requests')
			.map((l) => l.id);
		expect(drawing).toEqual(['object-hops', 'renders', 'warm-alarms', 'outbound-fetches']);
	});

	it('routes the replica pool at the storage meter, in bytes rather than lanes', () => {
		// a lane count against a byte allowance is a percentage of nothing; the cost is the copy
		const report = attributeSpend(full, { REPLICA_COUNT: '4' });
		const line = lineFor(report, 'replica-copies');
		expect(line.unit).toBe('bytes');
		expect(line.quantity).toBe(14_000_000 * 4);
		expect(line.meter).toBe('storage-bytes');
	});

	it('cannot price the pool when it cannot price one copy', () => {
		const report = attributeSpend({ imageStyles: 1, managedImages: 1 }, { REPLICA_COUNT: '4' });
		expect(lineFor(report, 'stored-bytes').quantity).toBeNull();
		expect(lineFor(report, 'replica-copies').quantity).toBeNull();
	});

	it('charges exactly the pool the router will address, ceiling included', () => {
		// The report follows `replicaCount()` rather than the raw var, so it charges what the router
		// routes to. That number is clamped at `ID_PARTITION_LANES`, because past it two lanes share
		// a residue class and mint the same forwarded id -- so a bill for 900 lanes would be for a
		// pool that cannot exist.
		const report = attributeSpend(full, { REPLICA_COUNT: '900' });
		expect(lineFor(report, 'replica-copies').quantity).toBe(14_000_000 * ID_PARTITION_LANES);
		// and below the ceiling it is still the number asked for
		const small = attributeSpend(full, { REPLICA_COUNT: '12' });
		expect(lineFor(small, 'replica-copies').quantity).toBe(14_000_000 * 12);
	});
});

describe('the quantity survives every meter being unmetered', () => {
	it('keeps the quantity on a daily meter, because unmetered is not uncounted', () => {
		expect(lineFor(attributeSpend({ rowsToday: 90_000 }), 'rows-written').quantity).toBe(
			90_000
		);
	});
});

describe('no line carries a dollar figure', () => {
	it('reports the quantity and the percentage instead, with the reason', () => {
		const report = attributeSpend(full);
		expect(report.usd).toBeNull();
		expect(report.usdReason).toContain('no per-unit price');
		expect(
			report.lines.some((l) => Object.keys(l).some((k) => /usd|dollar|price/i.test(k)))
		).toBe(false);
	});
});

describe('the percentages agree with the allowances', () => {
	it('round-trips every scored line back to its quantity', () => {
		for (const line of attributeSpend(full, { REPLICA_COUNT: '2' }).lines) {
			if (line.quantity === null || line.allowance === null) {
				expect(line.percentOfAllowance, line.id).toBeNull();
				continue;
			}
			expect(line.percentOfAllowance, line.id).not.toBeNull();
			const back = ((line.percentOfAllowance as number) / 100) * line.allowance;
			expect(back, line.id).toBeCloseTo(line.quantity, 6);
		}
	});
});

describe('the month projection', () => {
	it('multiplies today by the days in the month', () => {
		const line = projectMonth({ rowsToday: 2_000 }, 15).lines.find(
			(l) => l.id === 'rows-written'
		);
		expect(line?.perDay).toBe(2_000);
		expect(line?.month).toBe(2_000 * 30);
		expect(line?.basis).toBe('projected from today');
	});

	it('states the elapsed fraction rather than dividing by it', () => {
		// month-to-date over an elapsed fraction turns a few hours of day 1 into a month; the input
		// here is a daily counter, so the rate is what gets multiplied
		const early = projectMonth({ rowsToday: 2_000 }, 1);
		const late = projectMonth({ rowsToday: 2_000 }, 29);
		expect(early.elapsedFraction).toBeCloseTo(1 / 30, 6);
		expect(late.elapsedFraction).toBeCloseTo(29 / 30, 6);
		const monthOf = (p: typeof early) => p.lines.find((l) => l.id === 'rows-written')?.month;
		expect(monthOf(early)).toBe(monthOf(late));
	});

	it('flags day 1 instead of reporting a wild number', () => {
		const p = projectMonth({ rowsToday: 2_000 }, 1);
		expect(p.partialDay).toBe(true);
		expect(p.note).toContain('part of one day');
		expect(p.lines.every((l) => l.month === null || Number.isFinite(l.month))).toBe(true);
	});

	it('is not a partial day once a whole one has passed', () => {
		expect(projectMonth({ rowsToday: 2_000 }, 2).partialDay).toBe(false);
		expect(projectMonth({ rowsToday: 2_000 }, 2).note).toContain(
			'28 of 30 days are not observed'
		);
	});

	it.each([0, -5, 0.4, Number.NaN, Number.POSITIVE_INFINITY])(
		'clamps a day of %p into the month rather than dividing by it',
		(day) => {
			const p = projectMonth({ rowsToday: 2_000 }, day as number);
			expect(p.dayOfMonth).toBeGreaterThanOrEqual(1);
			expect(p.dayOfMonth).toBeLessThanOrEqual(p.daysInMonth);
			expect(Number.isFinite(p.elapsedFraction)).toBe(true);
			expect(p.elapsedFraction).toBeGreaterThan(0);
		}
	);

	it('clamps past the end of the month too', () => {
		expect(projectMonth({ rowsToday: 1 }, 44).dayOfMonth).toBe(30);
		expect(projectMonth({ rowsToday: 1 }, 44, undefined, 31).dayOfMonth).toBe(31);
	});

	it('never multiplies a figure that is already a whole month', () => {
		const line = projectMonth({ imageStyles: 4, managedImages: 100 }, 15).lines.find(
			(l) => l.id === 'image-transforms'
		);
		expect(line?.perDay).toBeNull();
		expect(line?.month).toBe(400);
		expect(line?.basis).toBe('already a whole month');
	});

	it('never multiplies a level either, because storage is not a rate', () => {
		const line = projectMonth({ storage: 14_000_000 }, 15).lines.find(
			(l) => l.id === 'stored-bytes'
		);
		expect(line?.perDay).toBeNull();
		expect(line?.month).toBe(14_000_000);
		expect(line?.basis).toBe('a level, not a rate');
	});

	it('carries the uncounted dimensions through as uncounted', () => {
		const line = projectMonth(full, 15).lines.find((l) => l.id === 'rows-read');
		expect(line?.month).toBeNull();
		expect(line?.percentOfAllowance).toBeNull();
		expect(line?.basis).toBe('nothing counts it');
	});
});
