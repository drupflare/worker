import { describe, expect, it } from 'vitest';
import {
	commitBudgetBytes,
	commitBudgetReached,
	crossedEvery,
	governorWriteBudget,
	retryAttempt,
	SliceOverrun
} from '../../../src/do/slice-budget';

/** N15: the slice parks before its commit can pass the stored-byte budget */
describe('the per-commit budget', () => {
	const budget = commitBudgetBytes(undefined);
	it('is 56 MiB by default and follows KEEL_COMMIT_MIB', () => {
		expect(budget).toBe(56 * 1_048_576);
		expect(commitBudgetBytes({ KEEL_COMMIT_MIB: '32' } as never)).toBe(32 * 1_048_576);
	});

	it('counts the most the cut can add, bounded by the frames, at 64 KiB a page', () => {
		// 1,191 resident dirty pages can add 74.4 MiB raw, so a slice with them parks at once
		expect(commitBudgetReached(0, 5_000, 1_191, 1 / 3, budget)).toBe(true);
		expect(commitBudgetReached(0, 100, 1_191, 1 / 3, budget)).toBe(false);
	});

	it('without a codec the cut alone can fill the budget, so it parks with nothing evicted', () => {
		expect(commitBudgetReached(0, 1_191, 1_191, 1, budget)).toBe(true);
	});
});

describe('the governor beside the byte budget', () => {
	it('keeps the raw page rule without the codec and lifts it with the codec', () => {
		expect(governorWriteBudget(undefined, false)).toBe(1_024);
		expect(governorWriteBudget(undefined, true)).toBe(Number.MAX_SAFE_INTEGER);
	});

	it('still honours an explicit KEEL_WRITE_BUDGET with the codec on', () => {
		expect(governorWriteBudget({ KEEL_WRITE_BUDGET: '300' } as never, true)).toBe(300);
	});

	it('sees a multiple of 64 that a row of several pages stepped over', () => {
		// a count that moves by 3 never lands on 64 exactly: 63 then 66
		expect(crossedEvery(63, 66, 64)).toBe(true);
		expect(crossedEvery(60, 63, 64)).toBe(false);
		expect(crossedEvery(0, 3_000, 1_024)).toBe(true);
	});
});

describe('the overrun with the codec on', () => {
	it('lets a compressing slice reach its byte budget before the raw ceiling stops it', async () => {
		const { overrunReached } = await import('../../../src/do/slice-budget');
		const budget = 64 * 1_048_576;
		// 160 MiB raw evicted at a ratio of 0.4 is 64 MiB stored: within budget, not an overrun
		expect(overrunReached(64 * 1_048_576, 2_560, budget, 2_048, true)).toBe(false);
		expect(overrunReached(129 * 1_048_576, 2_560, budget, 2_048, true)).toBe(true);
		expect(overrunReached(10 * 1_048_576, 2_049, budget, 2_048, false)).toBe(true);
		// a thrash: 8,195 page writes for 2,112 distinct pages is not an overrun while compressing, and 16x the ceiling in writes is
		expect(overrunReached(20 * 1_048_576, 2_112, budget, 2_048, true, 8_195)).toBe(false);
		expect(overrunReached(20 * 1_048_576, 2_112, budget, 2_048, true, 2_048 * 4 * 16 + 1)).toBe(
			true
		);
		expect(overrunReached(20 * 1_048_576, 8_193, budget, 2_048, true, 8_193)).toBe(true);
	});
});

describe('G23: the retry after an overrun keeps its flag', () => {
	const prior = { k: 3, polls: 40, lost: 1 };

	it('carries overran from the slice marker and the phase it reached', () => {
		expect(retryAttempt(prior, { phase: 'run', overran: true }, new Error('killed'))).toEqual({
			...prior,
			phase: 'run',
			overran: true
		});
	});

	it('carries overran from the SliceOverrun itself when the marker never landed', () => {
		expect(retryAttempt(prior, undefined, new SliceOverrun(5_750, 2_048)).overran).toBe(true);
	});

	it('adds no flag to a retry that did not overrun', () => {
		const next = retryAttempt(prior, { phase: 'boot' }, new Error('killed'));
		expect(next).toEqual({ ...prior, phase: 'boot' });
		expect('overran' in next).toBe(false);
	});
});

describe('G26: the parked commit is bounded by construction', async () => {
	const { CUT_ALLOWANCE_BYTES, DEFAULT_COMMIT_MIB, worstParkedCommitBytes, commitBudgetReached } =
		await import('../../../src/do/slice-budget');
	it('counts every frame-dirty page at 64 KiB, with no codec credit', () => {
		const budget = DEFAULT_COMMIT_MIB * 1_048_576;
		// 935 dirty frames reserve 58.4 MiB raw, so with 0 written the slice parks only if that plus the allowance passes
		expect(commitBudgetReached(0, 935, 935, 0.05, budget)).toBe(true);
		expect(commitBudgetReached(0, 100, 935, 0.05, budget)).toBe(false);
	});
	it("puts the worst parked commit at 56 MiB plus 6.6 MiB, 18.6 s on run L's fit and under the 30 s line", () => {
		const worst = worstParkedCommitBytes(DEFAULT_COMMIT_MIB * 1_048_576) / 1_048_576;
		expect(worst).toBeCloseTo(56 + CUT_ALLOWANCE_BYTES / 1_048_576, 6);
		expect(9.0 + 0.153 * worst).toBeLessThan(20);
	});
});

describe('G25: the collector sensor', async () => {
	const { collectorOnStack } = await import('../../../src/do/slice-budget');
	it('finds zend_gc_collect_cycles (12137) on a sampled stack from run L', () => {
		expect(collectorOnStack('12949,12137,1971,11352,11351,2314,2334,11717')).toBe(true);
		expect(collectorOnStack('12949,12517,10357,10676,10747,10720,10672,10652')).toBe(false);
	});
});
