import { describe, expect, it } from 'vitest';
import { KEEL_DEFAULTS } from '../../../src/do/keel-switch';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;

/** Keel is on by default: an object with no KEEL setting adopts every default, with or without KV */
describe('Keel on by default', () => {
	it('fills every part when KEEL is unset, and keeps one set explicitly', async () => {
		const env = await inObject(freshSite(), async (site: ServeDo) => {
			const saved = vars(site)['KEEL'];
			delete vars(site)['KEEL'];
			vars(site)['KEEL_RENDER_JOB'] = '0';
			await site.adoptSettings();
			const out = { ...(site.env as unknown as Record<string, string>) };
			vars(site)['KEEL'] = saved;
			return out;
		});
		expect(env['KEEL_CUT']).toBe(KEEL_DEFAULTS['KEEL_CUT']);
		expect(env['REBUILD_STEPPED']).toBe('1');
		expect(env['ARENA_PLANNER']).toBe('1');
		expect(env['KEEL_RENDER_JOB']).toBe('0');
	});

	it('forces every part off under KEEL=0, whatever else is set', async () => {
		const env = await inObject(freshSite(), async (site: ServeDo) => {
			const saved = vars(site)['KEEL'];
			vars(site)['KEEL'] = '0';
			vars(site)['KEEL_CUT'] = 'stream';
			await site.adoptSettings();
			const out = { ...(site.env as unknown as Record<string, string>) };
			vars(site)['KEEL'] = saved;
			delete vars(site)['KEEL_CUT'];
			return out;
		});
		expect(env['KEEL_CUT']).toBe('');
		expect(env['REBUILD_STEPPED']).toBe('0');
		expect(env['ARENA_PLANNER']).toBe('0');
	});
});
