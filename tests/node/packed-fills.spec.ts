import { describe, expect, it } from 'vitest';
import { categorize, fitLine, parseLines, summarize } from '../../scripts/measure/packed-fills';

describe('the packed-fills driver reads the spec output back', () => {
	it('takes only the tagged lines and parses each as JSON', () => {
		const text = [
			'stdout | tests/packed/flush-curve.spec.ts',
			'[packed-fills] {"cell":"b","n":4,"meter":12}',
			'unrelated vitest line',
			'[packed-fills] {"cell":"batch","k":1}'
		].join('\n');
		expect(parseLines(text)).toEqual([
			{ cell: 'b', n: 4, meter: 12 },
			{ cell: 'batch', k: 1 }
		]);
	});

	it('fits rows = a + b*N exactly on collinear points and reports the residual', () => {
		const line = fitLine([
			{ x: 1, y: 3 },
			{ x: 2, y: 5 },
			{ x: 4, y: 9 }
		]);
		expect(line.b).toBeCloseTo(2, 10);
		expect(line.a).toBeCloseTo(1, 10);
		expect(line.residualMax).toBeLessThan(1e-9);
	});

	it('summarises repeats as n, mean, min and max', () => {
		expect(summarize([2, 4, 6])).toEqual({ n: 3, mean: 4, min: 2, max: 6 });
	});

	it('splits a cell by table and keeps the unattributed remainder against the meter', () => {
		const split = categorize(
			[
				{ table: 'cfw_page', chargedRows: 1 },
				{ table: 'cfw_fill_queue', chargedRows: 1 },
				{ table: 'cfw_meta', chargedRows: 2 },
				{ table: 'setAlarm', chargedRows: 1 },
				{ table: 'cache_dynamic_page_cache', chargedRows: 3 },
				{ table: '__ddb_flush', chargedRows: 0 }
			],
			9
		);
		expect(split).toEqual({
			page: 1,
			queue: 1,
			plan: 0,
			meta: 2,
			alarmKv: 1,
			bins: 3,
			ddb: 0,
			other: 0,
			unattributed: 1
		});
	});
});
