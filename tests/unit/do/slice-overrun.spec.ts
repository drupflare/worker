import { describe, expect, it } from 'vitest';
import {
	attemptPageCeiling,
	DEFAULT_WRITE_BUDGET,
	SliceOverrun
} from '../../../src/do/slice-budget';

/** the stop for a slice whose park was refused */
describe('the overrun stop', () => {
	it('stops a synchronous eviction loop that runs past the ceiling (the shape of run H slice 62)', () => {
		const ceiling = attemptPageCeiling(undefined);
		let written = 0;
		const onPagesWritten = (n: number) => {
			if (n > ceiling) throw new SliceOverrun(n, ceiling);
		};
		expect(() => {
			for (;;) onPagesWritten(++written); // a refused park never ends this loop on its own
		}).toThrow(SliceOverrun);
		expect(written).toBe(ceiling + 1);
	});

	it('names the pages and the ceiling it stopped at', () => {
		const e = new SliceOverrun(2049, 2048);
		expect(e.message).toContain('2049');
		expect(e.message).toContain('2048');
	});

	it('defaults the write budget to 1,024', () => {
		expect(DEFAULT_WRITE_BUDGET).toBe(1024);
	});
});
