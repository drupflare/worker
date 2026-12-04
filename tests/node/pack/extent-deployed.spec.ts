import { describe, expect, it } from 'vitest';
import {
	armMismatch,
	summarise,
	withMeter,
	type Boot
} from '../../../scripts/measure/extent-deployed';

const MIB = 1_048_576;

const boot = (index: number, over: Partial<Boot> = {}): Boot => ({
	index,
	status: 200,
	secondStatus: 200,
	clientMs: 900,
	secondMs: 900,
	startedAt: index * 65_000,
	firstEndedAt: index * 65_000 + 5_000,
	secondStartedAt: index * 65_000 + 15_000,
	endedAt: index * 65_000 + 20_000,
	...over
});

describe('the arm a reading belongs to', () => {
	it('accepts an extent restore for the extent arm and a plain restore for the plain arm', () => {
		expect(
			armMismatch('extent', { used: true, extentPages: 295, memoryPages: 295 })
		).toBeUndefined();
		expect(armMismatch('plain', { used: true })).toBeUndefined();
	});

	it('names a run on the wrong build', () => {
		expect(armMismatch('extent', { used: true })).toMatch(/no extent/);
		expect(armMismatch('plain', { used: true, extentPages: 295 })).toMatch(/extent image/);
	});

	it('names a boot that did not restore at all', () => {
		expect(armMismatch('extent', { used: false, reason: 'off' })).toMatch(/did not restore/);
		expect(armMismatch('extent', undefined)).toMatch(/no boot image field/);
	});
});

describe('the meter row a boot owns', () => {
	it('attaches the row that overlaps the boot and leaves a boot with none unchanged', () => {
		const rows = [{ at: 0, maxMemoryBytes: 80 * MIB, exceededMemoryErrors: 0 }];
		const [first, second] = withMeter([boot(0), boot(1)], rows);
		expect(first!.meterBytes).toBe(80 * MIB);
		expect(second!.meterBytes).toBeUndefined();
	});

	it('summarises one line per boot and the median meter', () => {
		const lines = summarise('extent', [
			boot(0, {
				meterBytes: 80 * MIB,
				bootImage: { used: true, extentPages: 295, memoryPages: 295 }
			}),
			boot(1, { meterBytes: 90 * MIB })
		]);
		expect(lines).toHaveLength(4);
		expect(lines[1]).toContain('memory pages 295');
		expect(lines[3]).toContain('n 2');
	});
});
