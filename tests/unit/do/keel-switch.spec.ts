import { describe, expect, it } from 'vitest';
import { KEEL_DEFAULTS, keelEnv } from '../../../src/do/keel-switch';

/** N9 and E5, E8: one switch, a kill switch, and no change when neither is set */
describe('keelEnv', () => {
	it('fills every unset part when KEEL=1 and keeps a part set explicitly', () => {
		const env = keelEnv({ KEEL: '1', ELASTIC_FRAMES: '1191' } as never) as unknown as Record<
			string,
			string
		>;
		for (const [name, value] of Object.entries(KEEL_DEFAULTS)) {
			if (name !== 'ELASTIC_FRAMES') expect(env[name]).toBe(value);
		}
		expect(env['ELASTIC_FRAMES']).toBe('1191');
	});

	it('forces every part off when KEEL=0, whatever else is set', () => {
		const env = keelEnv({
			KEEL: '0',
			KEEL_CUT: 'stream',
			REBUILD_STEPPED: '1'
		} as never) as unknown as Record<string, string>;
		expect(env['KEEL_CUT']).toBe('');
		expect(env['REBUILD_STEPPED']).toBe('0');
		expect(env['ELASTIC_TRIGGER']).toBe('off');
	});

	it('returns the same env object when the switch is unset (the flat path sees no change)', () => {
		const env = { REBUILD_STEPPED: '1' } as never;
		expect(keelEnv(env)).toBe(env);
	});
});
