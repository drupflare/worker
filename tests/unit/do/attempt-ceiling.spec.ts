import { describe, expect, it } from 'vitest';
import { attemptPageCeiling, overrunCapture, pagedGcOff } from '../../../src/do/slice-budget';

/** N3, N4, G17 and G10 */
describe('the attempt ceiling', () => {
	it('is 128 MiB of 64 KiB pages by default and does not depend on the lost count', () => {
		expect(attemptPageCeiling(undefined)).toBe(2048);
		expect(attemptPageCeiling({ KEEL_ATTEMPT_MIB: '64' } as never)).toBe(1024);
	});

	it('bounds a chain: six attempts of a slice write at most six ceilings of evictions', () => {
		const perAttempt = attemptPageCeiling(undefined) * 65536;
		expect(6 * perAttempt).toBeLessThanOrEqual(768 * 1024 * 1024);
	});

	it('captures the wasm frame indexes and the eviction counts', () => {
		const stack =
			'Error: overrun\n    at x (wasm://wasm/0a:wasm-function[9727]:0x9c6547)\n    at y (wasm://wasm/0a:wasm-function[1421]:0x149c0b)';
		expect(overrunCapture(stack, 2049, { rowsWritten: 300, distinctWritten: 400 })).toEqual({
			evicted: 2049,
			rows: 300,
			distinct: 400,
			wasm: '9727,1421'
		});
	});

	it('turns the cycle collector off in the paged lane unless KEEL_PAGED_GC=on', () => {
		expect(pagedGcOff(undefined)).toBe(true);
		expect(pagedGcOff({ KEEL_PAGED_GC: 'on' } as never)).toBe(false);
	});
});
