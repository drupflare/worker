import { describe, expect, it } from 'vitest';
import {
	DEFAULT_SLICE_WALL_MS,
	DEFAULT_WRITE_BUDGET,
	PAGED_FACTOR_MAX,
	PAGED_FACTOR_MIN,
	SliceGovernor,
	cutReserve,
	pagedFactor,
	pagedPollBudget,
	sliceWallMs,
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
