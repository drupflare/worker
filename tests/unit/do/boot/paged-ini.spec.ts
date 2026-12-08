import { describe, expect, it } from 'vitest';
import { pagedIni } from '../../../../src/do/boot/php';
import { pagedGcOff } from '../../../../src/do/slice-budget';

/** G25: the paged lane boots with the cycle collector off at the ini, not only by a runtime call */
describe('the paged boot ini', () => {
	it('adds zend.enable_gc=0 for a paged boot that wants the collector off', () => {
		expect(pagedIni({ gcOff: true } as never)).toEqual(['zend.enable_gc=0']);
	});

	it('adds nothing to a flat boot or to a paged boot that keeps the collector', () => {
		expect(pagedIni(undefined)).toEqual([]);
		expect(pagedIni({ gcOff: false } as never)).toEqual([]);
	});

	it('follows KEEL_PAGED_GC, off unless it says on', () => {
		expect(pagedGcOff(undefined)).toBe(true);
		expect(pagedGcOff({ KEEL_PAGED_GC: 'on' } as never)).toBe(false);
	});
});
