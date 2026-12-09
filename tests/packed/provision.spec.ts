import { describe, expect, it } from 'vitest';
import { freshSite, inObject, serveDirect, type ServeDo } from '../helpers/serve-do';

describe('packed mode provisions and renders a fresh site', () => {
	it('migrates a fresh object and renders the front page through the object', async () => {
		const stub = freshSite();
		const out = await inObject(stub, async (site: ServeDo) => {
			const migrate = await site.fetch(
				new Request('https://do.local/__migrate?all=1&prefill=0')
			);
			const migrated = (await migrate.text()).slice(0, 300);
			const page = await serveDirect(site, '/');
			return { migrate: migrate.status, migrated, page: page.status };
		});
		expect(out.migrate, out.migrated).toBe(200);
		expect(out.page).toBe(200);
	});
});
