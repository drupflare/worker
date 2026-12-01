import { describe, expect, it } from 'vitest';
import { freshSite, inObject, type FillOutcome, type ServeDo } from '../../helpers/serve-do';

/**
 * A Durable Object with `CMS=joomla` replays the baked database, boots the interpreter on the
 * packed tree and answers the front page: real DO SQLite, the real interpreter, the real pack.
 *
 * Needs `bun run assets:joomla` and `bun scripts/pack/joomla.ts`. A clean checkout has neither.
 */

const ORIGIN = 'https://joomla.example';

type JoomlaSite = ServeDo & {
	migrator(): { runAll(): Promise<{ done: boolean; chunks: number }> };
};

const configure = (site: ServeDo): JoomlaSite => {
	Object.assign(site.env, {
		CMS: 'joomla',
		SQL_CHUNK_PREFIX: 'joomla/sql',
		SITE_ORIGIN: ORIGIN,
		HEAP_SNAPSHOT: '0'
	});
	return site as JoomlaSite;
};

type Page = {
	status: number;
	html: string;
	contentType: string;
	setCookie: string[];
	cacheControl?: string | null;
};

describe('joomla in a durable object', () => {
	it('replays the baked database, boots and answers 200 with Joomla markup', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const joomla = configure(site);
			const migrated = await joomla.migrator().runAll();
			const filled = (await joomla.fillOne('/', undefined, undefined, {
				origin: ORIGIN
			})) as FillOutcome & { page?: Page; error?: string };
			const admin = (await joomla.fillOne('/administrator/', undefined, undefined, {
				origin: ORIGIN
			})) as FillOutcome & { page?: Page; error?: string };
			const api = (await joomla.fillOne('/api/index.php/v1/banners', undefined, undefined, {
				origin: ORIGIN,
				accept: 'application/vnd.api+json'
			})) as FillOutcome & { page?: Page; error?: string };
			const live = async (path: string, accept?: string) => {
				const res = await site.fetch(
					new Request(`https://do.local/__serve?path=${encodeURIComponent(path)}`, {
						headers: {
							'x-forwarded-host': 'joomla.example',
							...(accept ? { accept } : {})
						}
					})
				);
				return {
					status: res.status,
					cacheControl: res.headers.get('cache-control'),
					setCookie: res.headers.get('set-cookie'),
					body: (await res.text()).slice(0, 300)
				};
			};
			const front = await live('/');
			const login = await live('/administrator/');
			const bare = await live('/api/index.php/v1/banners', 'application/vnd.api+json');
			return { migrated, filled, admin, api, front, login, bare };
		});
		expect(out.migrated.done).toBe(true);
		expect(JSON.stringify(out.filled).slice(0, 600)).toContain('"page"');
		expect(out.filled.page?.status).toBe(200);
		expect(out.filled.page?.html).toContain(
			'<meta name="generator" content="Joomla! - Open Source Content Management">'
		);
		expect(out.filled.page?.html).toContain('<title>Home</title>');
		expect(out.filled.page?.setCookie.join(';')).toMatch(/^[0-9a-f]{32}=/);
		expect(out.admin.page?.status).toBe(200);
		expect(out.admin.page?.html).toContain('<html lang="en-gb"');
		expect(out.api.page?.status).toBe(401);
		expect(out.api.page?.contentType).toMatch(/^application\/vnd\.api\+json/);
		for (const live of [out.front, out.login]) {
			expect(live.status).toBe(200);
			expect(live.cacheControl).toMatch(/no-store|private|no-cache/);
			expect(live.setCookie).toMatch(/^[0-9a-f]{32}=/);
		}
	}, 180_000);
});
