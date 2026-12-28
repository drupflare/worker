import { describe, expect, it } from 'vitest';
import type { SitePhpDurableObject } from '../../../src/site-do';

const { alarmBody } = await import('../../../src/do/alarm-body');

describe('an alarm starts its own effects ledger', () => {
	it("clears the last request's base before any phase runs", async () => {
		const site = {
			effectBase: { boots: 1, counts: { cfwFetch: 0 } },
			adoptSettings: async () => {
				throw new Error('stop before the phases');
			}
		};
		await expect(alarmBody(site as unknown as SitePhpDurableObject)).rejects.toThrow(
			'stop before the phases'
		);
		expect(site.effectBase).toBeUndefined();
	});
});
