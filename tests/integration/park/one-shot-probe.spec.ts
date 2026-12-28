import { describe, expect, it } from 'vitest';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

type Stats = { parkProbed?: boolean; park?: { state?: string } };

const CMS = {
	wordpress: { env: { SQL_CHUNK_PREFIX: 'wordpress/sql' }, origin: 'https://wp.example' },
	joomla: { env: { SQL_CHUNK_PREFIX: 'joomla/sql' }, origin: 'https://joomla.example' }
} as const;

describe('a one-shot CMS probes the park during its render', () => {
	it.each(Object.keys(CMS) as (keyof typeof CMS)[])(
		'%s: a real front-page render leaves the probe answered on the object',
		async (cms) => {
			const { env, origin } = CMS[cms];
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				Object.assign(site.env, {
					CMS: cms,
					...env,
					SITE_ORIGIN: origin,
					HEAP_SNAPSHOT: '0'
				});
				await (site as ServeDo & { migrator(): { runAll(): Promise<unknown> } })
					.migrator()
					.runAll();
				await site.fillOne('/', undefined, undefined, { origin });
				const stats = (await (
					await site.fetch(new Request('https://do.local/__serve-stats'))
				).json()) as Stats;
				return { probed: stats.parkProbed, state: stats.park?.state };
			});
			expect(out.probed).toBe(true);
			expect(out.state).toBe('installed');
		},
		120_000
	);
});
