import { describe, expect, it } from 'vitest';
import {
	ceilingVerdict,
	parseWranglerGzipBytes,
	parseWranglerRawBytes
} from '../../../scripts/check/bundle';
import { SIZE_CEILING } from '../../../scripts/measure/bundle-size';

describe('wrangler prints KiB and the ceiling is bytes', () => {
	it('converts the gzip figure', () => {
		expect(parseWranglerGzipBytes('Total Upload: 3707.69 KiB / gzip: 2808.67 KiB')).toBe(
			2_876_078
		);
		expect(parseWranglerGzipBytes('gzip: 2.5 MiB')).toBe(2_621_440);
		expect(parseWranglerGzipBytes('--dry-run: exiting now.')).toBeUndefined();
	});

	it('reads the uncompressed figure, which is the one the limit is on', () => {
		const line = 'Total Upload: 13261.93 KiB / gzip: 3985.48 KiB';
		expect(parseWranglerRawBytes(line)).toBe(13_580_216);
		expect(parseWranglerRawBytes('Total Upload: 2.5 MiB / gzip: 1.0 MiB')).toBe(2_621_440);
		expect(parseWranglerRawBytes('--dry-run: exiting now.')).toBeUndefined();
	});

	it('scores against the 64 MiB uncompressed ceiling', () => {
		expect(ceilingVerdict(13_580_216)).toEqual({ fits: true, headroom: 53_528_648 });
		expect(ceilingVerdict(SIZE_CEILING)).toEqual({ fits: true, headroom: 0 });
		expect(ceilingVerdict(SIZE_CEILING + 1)).toEqual({ fits: false, headroom: -1 });
	});
});
