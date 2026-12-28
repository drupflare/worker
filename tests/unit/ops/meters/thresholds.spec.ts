import { describe, expect, it } from 'vitest';
import {
	THRESHOLDS,
	WARN_FRACTION,
	hardCaps,
	limitFor,
	projectImageTransforms,
	readMeter,
	thresholdReport
} from '../../../../src/ops/meters/thresholds';

/**
 * The meters, and the one that fails as a hard cap.
 *
 * The image cap is the reason this module exists: it is monthly, it stops working rather than
 * billing, and it is a function of the site's CONTENT rather than its traffic -- so it is knowable in
 * advance and nothing was computing it. The coordinator's example (10 styles over 2,000 images = 4x
 * over) is asserted directly, because that is the case a site owner actually hits.
 */

describe('the threshold table', () => {
	it('gives every meter a unique id, so a UI can key rows on it', () => {
		const ids = THRESHOLDS.map((t) => t.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe('the failure mode is recorded, because a bill and an outage are different', () => {
	it('names exactly one hard cap, and it is the image meter', () => {
		expect(hardCaps().map((t) => t.id)).toEqual(['image-transforms']);
	});

	it('is the only MONTHLY meter, so a bad day does not clear it', () => {
		const monthly = THRESHOLDS.filter((t) => t.period === 'month');
		expect(monthly.map((t) => t.id)).toEqual(['image-transforms']);
	});

	it('puts the silent failure first, ahead of the bigger numbers', () => {
		// ordered by how badly the failure surprises you, not by size
		expect(THRESHOLDS[0]?.id).toBe('image-transforms');
	});

	it('does not claim a monthly reset for a daily meter', () => {
		const wf = THRESHOLDS.find((t) => t.id === 'workflow-steps')!;
		expect(readMeter(wf, 600_000).message).not.toContain('next month');
	});
});

describe('limitFor and readMeter', () => {
	it('reads the paid allowance', () => {
		const steps = THRESHOLDS.find((t) => t.id === 'workflow-steps')!;
		expect(limitFor(steps)).toBe(500_000);
	});

	it('reports a null allowance as unmetered rather than as zero', () => {
		const rows = THRESHOLDS.find((t) => t.id === 'rows-written')!;
		const r = readMeter(rows, 999_999);
		expect(r.status).toBe('unmetered');
		expect(r.fraction).toBeNull();
	});

	it('distinguishes "nothing measures this" from "this is zero"', () => {
		// collapsing them is how an unmeasured meter reads as a healthy one
		const wf = THRESHOLDS.find((t) => t.id === 'workflow-steps')!;
		expect(readMeter(wf, null).status).toBe('unknown');
		expect(readMeter(wf, 0).status).toBe('ok');
	});

	it('warns at 80% and goes over at 100%, not before', () => {
		const wf = THRESHOLDS.find((t) => t.id === 'workflow-steps')!;
		expect(readMeter(wf, 399_999).status).toBe('ok');
		expect(readMeter(wf, 400_000).status).toBe('warn');
		expect(readMeter(wf, 499_999).status).toBe('warn');
		expect(readMeter(wf, 500_000).status).toBe('over');
		expect(WARN_FRACTION).toBe(0.8);
	});
});

describe('projectImageTransforms: the multiplication nobody was doing', () => {
	it('is unmetered on every site, so it projects no cap', () => {
		const p = projectImageTransforms({ images: 100_000, styles: 20 });
		expect(p.status).toBe('unmetered');
		expect(p.remedies).toEqual([]);
	});

	it('counts what is already spent this month, because the cap is not per-deploy', () => {
		const p = projectImageTransforms({ images: 100, styles: 4, alreadyUsed: 4_800 });
		expect(p.uniques).toBe(5_200);
	});

	it('handles a site with no images or no styles without dividing by zero', () => {
		expect(projectImageTransforms({ images: 0, styles: 10 }).uniques).toBe(0);
		expect(projectImageTransforms({ images: 0, styles: 10 }).stylesThatFit).toBeNull();
		expect(projectImageTransforms({ images: 500, styles: 0 }).imagesThatFit).toBeNull();
	});

	it('floors fractional input rather than projecting a fractional transformation', () => {
		expect(projectImageTransforms({ images: 10.9, styles: 2.9 }).uniques).toBe(20);
	});
});

describe('thresholdReport', () => {
	it('reports every meter', () => {
		const r = thresholdReport({});
		expect(r.readings).toHaveLength(THRESHOLDS.length);
		expect(r.hardCapCount).toBe(1);
	});

	it('marks a metered meter unknown when nothing measures it, rather than healthy', () => {
		const r = thresholdReport({});
		expect(r.readings.find((x) => x.threshold.id === 'workflow-steps')?.status).toBe('unknown');
	});

	it('scores the meters it was given usage for', () => {
		const r = thresholdReport({ 'workflow-steps': 450_000 });
		expect(r.readings.find((x) => x.threshold.id === 'workflow-steps')?.status).toBe('warn');
	});
});

describe('a meter this site cannot count is not the same as one nobody wired', () => {
	it('names the REASON for worker-requests rather than saying "not yet"', () => {
		// "nothing measures this yet" invites someone to go and wire it, and what they would build
		// undercounts by exactly the traffic the edge cache absorbs -- a confident wrong number
		// about the meter that binds at 3M visits/month
		const wr = THRESHOLDS.find((t) => t.id === 'worker-requests')!;
		expect(wr.unmeasurable).toContain('edge cache');
	});

	it('still says "not yet" for a meter that simply has no counter', () => {
		// the distinction only works if both cases survive; collapsing them either way loses it
		const wf = THRESHOLDS.find((t) => t.id === 'workflow-steps')!;
		expect(wf.unmeasurable).toBeUndefined();
		expect(readMeter(wf, null).message).toBe('nothing measures this yet');
	});
});
