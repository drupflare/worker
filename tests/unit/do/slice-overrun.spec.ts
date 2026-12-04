import { describe, expect, it } from 'vitest';
import {
	DEFAULT_WRITE_BUDGET,
	overrunCeiling,
	overrunFactor,
	SliceOverrun
} from '../../../src/do/slice-budget';

/** M4 and M5 (follow-up 7) */
describe('the overrun ceiling', () => {
	it('is the budget times the factor, doubling with each lost retry and capped at 16x', () => {
		expect(overrunCeiling(1024, 4, 0)).toBe(4096);
		expect(overrunCeiling(1024, 4, 1)).toBe(8192);
		expect(overrunCeiling(1024, 4, 9)).toBe(1024 * 4 * 16);
	});

	it('stops a synchronous eviction loop that runs past it (the shape of run H slice 62)', () => {
		const ceiling = overrunCeiling(512, 4, 0);
		let written = 0;
		const onPagesWritten = (n: number) => {
			if (n > ceiling) throw new SliceOverrun(n, ceiling);
		};
		expect(() => {
			for (;;) onPagesWritten(++written); // a refused park never ends this loop on its own
		}).toThrow(SliceOverrun);
		expect(written).toBe(ceiling + 1);
	});

	it('defaults: factor 4, write budget 1,024', () => {
		expect(overrunFactor(undefined)).toBe(4);
		expect(DEFAULT_WRITE_BUDGET).toBe(1024);
	});
});
