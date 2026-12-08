import { describe, expect, it } from 'vitest';
import {
	FLAT_COOLDOWN_KEY,
	flatCooldownOn,
	pagedWorkLive,
	startFlatCooldown
} from '../../../src/do/route-ledger';
import { epochPoolBytes } from '../../../src/do/slice-budget';

/** G22 sizing, and Q4's site-wide hold on flat boots */
describe('the epoch pool size', () => {
	const MiB = 1_048_576;
	it('keeps the configured raw pool without the codec', () => {
		expect(epochPoolBytes(undefined, 6 * MiB, false, false)).toBe(6 * MiB);
		expect(epochPoolBytes(undefined, 6 * MiB, false, true)).toBe(6 * MiB);
	});
	it('is 6 MiB of stored forms with the codec, and the same after an overrun, unless set', () => {
		expect(epochPoolBytes(undefined, 6 * MiB, true, false)).toBe(6 * MiB);
		expect(epochPoolBytes(undefined, 6 * MiB, true, true)).toBe(6 * MiB);
		expect(epochPoolBytes({ KEEL_OVERRUN_POOL_MIB: '48' } as never, 6 * MiB, true, true)).toBe(
			48 * MiB
		);
		expect(epochPoolBytes({ KEEL_POOL_MIB: '24' } as never, 6 * MiB, true, false)).toBe(
			24 * MiB
		);
	});
});

describe('the flat cooldown', () => {
	it('holds flat boots site-wide for its length, then lets them through', () => {
		const meta = new Map<string, string>();
		let now = 1_000;
		const site = {
			nowMs: () => now,
			metaGet: (k: string) => meta.get(k) ?? null,
			metaSet: (k: string, v: string) => void meta.set(k, v)
		};
		expect(flatCooldownOn(site as never)).toBe(false);
		startFlatCooldown(site as never, 60_000);
		expect(meta.get(FLAT_COOLDOWN_KEY)).toBe('61000');
		expect(flatCooldownOn(site as never)).toBe(true);
		now = 61_001;
		expect(flatCooldownOn(site as never)).toBe(false);
	});

	it('sends job-capable routes to the job while it is on, and not after', () => {
		const meta = new Map<string, string>();
		let now = 1_000;
		const site = {
			nowMs: () => now,
			metaGet: (k: string) => meta.get(k) ?? null,
			metaSet: (k: string, v: string) => void meta.set(k, v)
		};
		expect(pagedWorkLive(site as never)).toBe(false);
		startFlatCooldown(site as never, 60_000);
		expect(pagedWorkLive(site as never)).toBe(true);
		now = 61_001;
		expect(pagedWorkLive(site as never)).toBe(false);
	});
});
