import { describe, expect, it } from 'vitest';
import { halvedPagedPolls, MIN_POLLS, pagedPolls } from '../../../src/do/continuation';
import {
	cutReserve,
	DEFAULT_MAX_SLICE_POLLS,
	DEFAULT_NOPROGRESS_SLICES,
	DEFAULT_REBUILD_RESTARTS,
	DEFAULT_REBUILD_ROWS,
	DEFAULT_SLICE_DECODES,
	DEFAULT_SLICE_WALL_MS,
	DEFAULT_WRITE_BUDGET,
	ESCALATED_MAX_FRAMES,
	escalatedFrames,
	maxSlicePolls,
	nextRestartStreak,
	nextSliceBoost,
	noProgressSlices,
	PAGED_FACTOR_MAX,
	PAGED_FACTOR_MIN,
	pagedFactor,
	pagedPollBudget,
	rebuildRestarts,
	rebuildRowCap,
	restartLoop,
	sliceDecodes,
	SliceGovernor,
	sliceWallMs,
	stallVerdict,
	writeBudget
} from '../../../src/do/slice-budget';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, unknown>) => vars as unknown as SiteEnv;

describe('writeBudget', () => {
	it('defaults when unset', () => {
		expect(writeBudget(undefined)).toBe(DEFAULT_WRITE_BUDGET);
		expect(writeBudget(env({}))).toBe(DEFAULT_WRITE_BUDGET);
	});

	it('reads a numeric string and a number', () => {
		expect(writeBudget(env({ KEEL_WRITE_BUDGET: '256' }))).toBe(256);
		expect(writeBudget(env({ KEEL_WRITE_BUDGET: 256 }))).toBe(256);
	});

	it.each([0, -1, 1.5, '1.5', 'abc'])('falls back on %s', (value) => {
		expect(writeBudget(env({ KEEL_WRITE_BUDGET: value }))).toBe(DEFAULT_WRITE_BUDGET);
	});
});

describe('sliceWallMs', () => {
	it('defaults when unset', () => {
		expect(sliceWallMs(undefined)).toBe(DEFAULT_SLICE_WALL_MS);
		expect(sliceWallMs(env({}))).toBe(DEFAULT_SLICE_WALL_MS);
	});

	it('reads a numeric string and a number', () => {
		expect(sliceWallMs(env({ KEEL_SLICE_WALL_MS: '5000' }))).toBe(5000);
		expect(sliceWallMs(env({ KEEL_SLICE_WALL_MS: 5000 }))).toBe(5000);
	});

	it.each([0, -1, 1.5, '1.5', 'abc'])('falls back on %s', (value) => {
		expect(sliceWallMs(env({ KEEL_SLICE_WALL_MS: value }))).toBe(DEFAULT_SLICE_WALL_MS);
	});
});

describe('cutReserve', () => {
	it('adds every frame to every identity page', () => {
		expect(cutReserve(800, 40)).toBe(840);
	});
});

describe('pagedFactor', () => {
	it('is the L4 point at 800 frames', () => {
		expect(pagedFactor(800)).toBeCloseTo(4.9, 10);
	});

	it('is the L4 point at 1,300 frames', () => {
		expect(pagedFactor(1300)).toBeCloseTo(3.0, 10);
	});

	it('is the mean of the two points at their midpoint', () => {
		expect(pagedFactor(1050)).toBeCloseTo((4.9 + 3.0) / 2, 10);
	});

	it('clamps to the maximum at 64 frames', () => {
		expect(pagedFactor(64)).toBe(PAGED_FACTOR_MAX);
	});

	it('clamps to the minimum at 4,000 frames', () => {
		expect(pagedFactor(4000)).toBe(PAGED_FACTOR_MIN);
	});

	it.each([NaN, 0, -5, Infinity])('gives the maximum for %s frames', (frames) => {
		expect(pagedFactor(frames)).toBe(PAGED_FACTOR_MAX);
	});
});

describe('pagedPollBudget', () => {
	it('is never below 1', () => {
		expect(pagedPollBudget(0, 800)).toBe(1);
		expect(pagedPollBudget(1, 4000)).toBe(1);
	});

	it('rises as frames rise, because the paged factor falls', () => {
		const budgets = [400, 800, 1000, 1300, 2000].map((frames) =>
			pagedPollBudget(1_000_000, frames)
		);
		expect(budgets).toEqual([...budgets].sort((a, b) => a - b));
		expect(new Set(budgets).size).toBe(budgets.length);
	});
});

describe('SliceGovernor', () => {
	function governor(budget: number, wallMs: number, clock: { t: number }) {
		const arms: number[] = [];
		const g = new SliceGovernor({
			writeBudget: budget,
			wallMs,
			now: () => clock.t,
			arm: () => arms.push(1)
		});
		return { g, arms };
	}

	it('does not arm for writes below the budget', () => {
		const { g, arms } = governor(512, 8000, { t: 0 });
		g.noteWrites(511);
		expect(arms).toHaveLength(0);
		expect(g.endedBy(true, false)).toBe('polls');
	});

	it('arms when writes equal the budget', () => {
		const { g, arms } = governor(512, 8000, { t: 0 });
		g.noteWrites(512);
		expect(arms).toHaveLength(1);
		expect(g.endedBy(true, false)).toBe('writes');
	});

	it('does not arm again on a later write call', () => {
		const { g, arms } = governor(512, 8000, { t: 0 });
		g.noteWrites(512);
		g.noteWrites(600);
		expect(arms).toHaveLength(1);
	});

	it('arms the wall rule once at the limit', () => {
		const clock = { t: 1000 };
		const { g, arms } = governor(512, 8000, clock);
		clock.t = 8999;
		g.noteBoundary();
		expect(arms).toHaveLength(0);
		clock.t = 9000;
		g.noteBoundary();
		clock.t = 20_000;
		g.noteBoundary();
		expect(arms).toHaveLength(1);
		expect(g.endedBy(true, false)).toBe('wall');
	});

	it('reports the first rule that fired', () => {
		const clock = { t: 0 };
		const { g, arms } = governor(512, 8000, clock);
		clock.t = 8000;
		g.noteBoundary();
		g.noteWrites(512);
		expect(arms).toHaveLength(1);
		expect(g.endedBy(true, false)).toBe('wall');
	});

	it('arms the decode rule once at the budget and reports it', () => {
		const arms: number[] = [];
		const g = new SliceGovernor({
			writeBudget: 512,
			decodeBudget: 100,
			wallMs: 8000,
			now: () => 0,
			arm: () => arms.push(1)
		});
		g.noteDecodes(99);
		expect(arms).toHaveLength(0);
		g.noteDecodes(100);
		g.noteDecodes(500);
		expect(arms).toHaveLength(1);
		expect(g.endedBy(true, false)).toBe('decodes');
	});

	it('has no decode rule unless a budget is given', () => {
		const { g, arms } = governor(512, 8000, { t: 0 });
		g.noteDecodes(1_000_000);
		expect(arms).toHaveLength(0);
	});

	it('reports writes when writes fired before the wall', () => {
		const clock = { t: 0 };
		const { g } = governor(512, 8000, clock);
		g.noteWrites(512);
		clock.t = 8000;
		g.noteBoundary();
		expect(g.endedBy(true, false)).toBe('writes');
	});

	it('reports polls when parked with no rule armed', () => {
		const { g } = governor(512, 8000, { t: 0 });
		expect(g.endedBy(true, false)).toBe('polls');
	});

	it('reports done when finished, even after a rule armed', () => {
		const { g } = governor(512, 8000, { t: 0 });
		g.noteWrites(512);
		expect(g.endedBy(false, true)).toBe('done');
	});

	it('throws when the slice neither parked nor finished', () => {
		const { g } = governor(512, 8000, { t: 0 });
		expect(() => g.endedBy(false, false)).toThrow('slice ended without parking or finishing');
	});
});

describe('noProgressSlices', () => {
	it('defaults to 2 when unset or invalid', () => {
		expect(noProgressSlices(undefined)).toBe(DEFAULT_NOPROGRESS_SLICES);
		expect(noProgressSlices(env({ KEEL_NOPROGRESS_SLICES: '0' }))).toBe(2);
		expect(noProgressSlices(env({ KEEL_NOPROGRESS_SLICES: 'x' }))).toBe(2);
	});

	it('reads a whole number', () => {
		expect(noProgressSlices(env({ KEEL_NOPROGRESS_SLICES: '4' }))).toBe(4);
	});
});

describe('stallVerdict', () => {
	it('resets the idle count on a slice that progressed', () => {
		expect(stallVerdict({ idle: 1 }, true, 2)).toEqual({ idle: 0, action: 'continue' });
	});

	it('counts idle slices and continues under the limit', () => {
		expect(stallVerdict({ idle: 0 }, false, 2)).toEqual({ idle: 1, action: 'continue' });
	});

	it('escalates once the idle count reaches the limit', () => {
		expect(stallVerdict({ idle: 1 }, false, 2)).toEqual({ idle: 2, action: 'escalate' });
	});

	it('fails the job when an escalated job makes no progress on its next slice', () => {
		expect(stallVerdict({ idle: 2, escalated: true }, false, 2)).toEqual({
			idle: 3,
			action: 'fail'
		});
	});

	it('lets an escalated job continue once a slice progresses', () => {
		expect(stallVerdict({ idle: 3, escalated: true }, true, 2)).toEqual({
			idle: 0,
			action: 'continue'
		});
	});
});

describe('escalatedFrames', () => {
	it('doubles the frame count up to the 104 MiB arena', () => {
		expect(escalatedFrames(600)).toBe(1200);
		expect(escalatedFrames(1200)).toBe(ESCALATED_MAX_FRAMES);
	});

	it('never shrinks a count already past the cap', () => {
		expect(escalatedFrames(2000)).toBe(2000);
	});
});

describe('rebuild restart loop', () => {
	it('defaults to 3 restarts and reads a whole number', () => {
		expect(rebuildRestarts(undefined)).toBe(DEFAULT_REBUILD_RESTARTS);
		expect(rebuildRestarts(env({ KEEL_REBUILD_RESTARTS: '5' }))).toBe(5);
	});

	it('grows the streak while the container stays missing and clears it on a healthy finish', () => {
		expect(nextRestartStreak(0, true)).toBe(1);
		expect(nextRestartStreak(2, true)).toBe(3);
		expect(nextRestartStreak(2, false)).toBe(0);
	});

	it('stops starts at the limit, not before', () => {
		expect(restartLoop(2, 3)).toBe(false);
		expect(restartLoop(3, 3)).toBe(true);
	});
});

describe('rebuildRowCap', () => {
	it('defaults when unset and reads a whole number', () => {
		expect(rebuildRowCap(undefined)).toBe(DEFAULT_REBUILD_ROWS);
		expect(rebuildRowCap(env({ KEEL_REBUILD_ROWS: '5000' }))).toBe(5000);
	});
});

describe('sliceDecodes', () => {
	it('defaults when unset or below the floor', () => {
		expect(sliceDecodes(undefined)).toBe(DEFAULT_SLICE_DECODES);
		expect(sliceDecodes(env({}))).toBe(DEFAULT_SLICE_DECODES);
		expect(sliceDecodes(env({ KEEL_SLICE_DECODES: '10' }))).toBe(DEFAULT_SLICE_DECODES);
	});

	it('reads a count from a string or a number', () => {
		expect(sliceDecodes(env({ KEEL_SLICE_DECODES: '2000' }))).toBe(2000);
		expect(sliceDecodes(env({ KEEL_SLICE_DECODES: 3000 }))).toBe(3000);
	});
});

describe('maxSlicePolls', () => {
	it('defaults when unset or below the least value', () => {
		expect(maxSlicePolls(undefined)).toBe(DEFAULT_MAX_SLICE_POLLS);
		expect(maxSlicePolls(env({}))).toBe(DEFAULT_MAX_SLICE_POLLS);
		for (const bad of ['99999', '0', '-5', 'soon', '', 1.5])
			expect(maxSlicePolls(env({ KEEL_MAX_SLICE_POLLS: bad }))).toBe(DEFAULT_MAX_SLICE_POLLS);
	});

	it('reads a whole number at or above 100,000', () => {
		expect(maxSlicePolls(env({ KEEL_MAX_SLICE_POLLS: '100000' }))).toBe(100_000);
		expect(maxSlicePolls(env({ KEEL_MAX_SLICE_POLLS: 800_000 }))).toBe(800_000);
	});
});

describe('the paged slice cap', () => {
	it('caps a fresh and a retry budget at the default', () => {
		expect(pagedPollBudget(9_250_000, 800)).toBeGreaterThan(DEFAULT_MAX_SLICE_POLLS);
		expect(pagedPolls(9_250_000, false, 800)).toBe(DEFAULT_MAX_SLICE_POLLS);
		expect(pagedPolls(9_250_000, true, 800)).toBe(DEFAULT_MAX_SLICE_POLLS);
	});

	it('takes KEEL_MAX_SLICE_POLLS over the default for both paths', () => {
		const set = env({ KEEL_MAX_SLICE_POLLS: '500000' });
		expect(pagedPolls(9_250_000, false, 800, set)).toBe(500_000);
		expect(pagedPolls(9_250_000, true, 800, set)).toBe(500_000);
	});

	it('leaves a budget under the cap alone on the retry path', () => {
		expect(pagedPolls(400_000, true, 800)).toBe(400_000);
	});

	it('sizes a fresh budget under the cap by the paged factor', () => {
		expect(pagedPolls(1_000_000, false, 800)).toBe(pagedPollBudget(1_000_000, 800));
	});

	it('halves a lost slice to the floor, and no halved budget exceeds the cap', () => {
		const floor = pagedPollBudget(MIN_POLLS, 800);
		let polls = 9_250_000;
		for (let i = 0; i < 40; i++) {
			const next = halvedPagedPolls(polls, 800);
			expect(next).toBeLessThanOrEqual(DEFAULT_MAX_SLICE_POLLS);
			expect(next).toBeLessThanOrEqual(polls);
			polls = next;
		}
		expect(polls).toBe(floor);
	});

	it('lets an explicit cap below the floor win over the floor', () => {
		expect(halvedPagedPolls(9_250_000, 800, env({ KEEL_MAX_SLICE_POLLS: '100000' }))).toBe(
			100_000
		);
	});
});

describe('the slice boost', () => {
	it('doubles while slices end fast, and drops back after a slow one', () => {
		let boost = 1;
		for (const [ms, grown] of [
			[300, 2],
			[600, 4],
			[900, 8],
			[900, 16],
			[900, 16]
		] as const) {
			boost = nextSliceBoost(boost, ms);
			expect(boost).toBe(grown);
		}
		// the slowest deployed rate runs the capped slice in about 12 s
		expect(nextSliceBoost(boost, 96_000)).toBe(1);
		expect(nextSliceBoost(1, 12_000)).toBe(1);
	});

	it('earns nothing from a clock that did not move', () => {
		expect(nextSliceBoost(4, 0)).toBe(1);
		expect(nextSliceBoost(1, Number.NaN)).toBe(1);
	});
});
