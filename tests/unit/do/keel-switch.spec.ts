import { describe, expect, it } from 'vitest';
import { KEEL_DEFAULTS, keelEnv } from '../../../src/do/keel-switch';

/** N9 and E5, E8: Keel is on by default, KEEL=0 is the kill switch, and a part set explicitly wins */
describe('keelEnv', () => {
	it('fills every unset part, with KEEL unset or 1, and keeps a part set explicitly', () => {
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
		expect(env['KEEL_HEAVY_ROUTES']).toBe('0');
		expect(env['ARENA_PLANNER']).toBe('0');
	});

	it('turns the weight planner on by default', () => {
		expect(KEEL_DEFAULTS['ARENA_PLANNER']).toBe('1');
		expect((keelEnv({} as never) as unknown as Record<string, string>)['ARENA_PLANNER']).toBe(
			'1'
		);
	});

	it('is on when KEEL is unset', () => {
		const env = keelEnv({} as never) as unknown as Record<string, string>;
		for (const [name, value] of Object.entries(KEEL_DEFAULTS)) expect(env[name]).toBe(value);
	});

	it('fills nothing under KEEL=explicit', () => {
		const env = { KEEL: 'explicit', REBUILD_STEPPED: '1' } as never;
		expect(keelEnv(env)).toBe(env);
	});

	it('returns the same env object when every part is already set', () => {
		const env = { ...KEEL_DEFAULTS } as never;
		expect(keelEnv(env)).toBe(env);
	});

	it('keeps a part switched off explicitly while the rest stay on', () => {
		const env = keelEnv({ KEEL_RENDER_JOB: '0' } as never) as unknown as Record<string, string>;
		expect(env['KEEL_RENDER_JOB']).toBe('0');
		expect(env['KEEL_CUT']).toBe('stream');
	});
});
