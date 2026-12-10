import { beforeEach, describe, expect, it } from 'vitest';
import { keelStats, resetKeelStats } from '../../../src/do/keel-stats';

describe('keelStats', () => {
	beforeEach(resetKeelStats);

	it('starts at zero with no optional fields', () => {
		expect(keelStats).toEqual({
			cutPeakBytes: 0,
			pagesWrittenThisInvocation: 0,
			writeBudget: 0,
			frames: 0,
			streamCuts: 0,
			memoryOverCap: 0,
			noProgress: 0,
			noProgressEscalations: 0,
			noProgressFailures: 0,
			rowCapFailures: 0
		});
	});

	it('resets every field, optional ones included', () => {
		keelStats.cutPeakBytes = 9;
		keelStats.sliceEndedBy = 'writes';
		keelStats.prewarm = { triggers: ['regex'], ms: 5 };
		resetKeelStats();
		expect('sliceEndedBy' in keelStats).toBe(false);
		expect('prewarm' in keelStats).toBe(false);
		expect(keelStats.cutPeakBytes).toBe(0);
	});
});
