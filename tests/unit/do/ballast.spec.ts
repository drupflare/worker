import { describe, expect, it } from 'vitest';
import { ballastMaxMiB, ballastSlice, runBallast } from '../../../src/do/ballast';

/** the memory-margin measurement: ballast held rung by rung, traced before the next is taken */
describe('the ballast ladder', () => {
	it('is off unless KEEL_BALLAST_SLICE names a slice', () => {
		expect(ballastSlice(undefined)).toBeUndefined();
		expect(ballastSlice({ KEEL_BALLAST_SLICE: '0' } as never)).toBeUndefined();
		expect(ballastSlice({ KEEL_BALLAST_SLICE: 'x' } as never)).toBeUndefined();
		expect(ballastSlice({ KEEL_BALLAST_SLICE: '4' } as never)).toBe(4);
	});

	it('holds 80 MiB at most by default and follows KEEL_BALLAST_MAX_MIB', () => {
		expect(ballastMaxMiB(undefined)).toBe(80);
		expect(ballastMaxMiB({ KEEL_BALLAST_MAX_MIB: '24' } as never)).toBe(24);
		expect(ballastMaxMiB({ KEEL_BALLAST_MAX_MIB: '1' } as never)).toBe(80);
	});

	it('traces each rung before waiting, stops at the maximum and returns what it held', async () => {
		const rungs: number[] = [];
		const order: string[] = [];
		const total = await runBallast({
			maxMiB: 16,
			stepMiB: 4,
			wait: async () => void order.push('wait'),
			onRung: (mib) => {
				rungs.push(mib);
				order.push(`rung${mib}`);
			}
		});
		expect(rungs).toEqual([4, 8, 12, 16]);
		expect(total).toBe(16);
		expect(order.slice(0, 2)).toEqual(['rung4', 'wait']);
	});
});
