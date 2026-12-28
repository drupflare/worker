import { describe, expect, it, vi } from 'vitest';
import type { AlarmContext } from '../../../src/do/alarm/context';
import { planBootImage } from '../../../src/do/boot/image';
import { joomlaCronPhase, joomlaWebcronKey } from '../../../src/joomla/cron';
import { joomlaRender } from '../../../src/joomla/site-php';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { phpQuoted } from '../../../src/wordpress/site-php';
import { freshSite, inObject, type FillOutcome, type ServeDo } from '../../helpers/serve-do';
import { multipartBody } from '../../helpers/wordpress-php';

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
		// the 401 ends in exit(); its body is what Joomla printed before it
		expect(JSON.parse(out.api.page?.html ?? '')).toHaveProperty('errors');
		expect(JSON.parse(out.bare.body)).toHaveProperty('errors');
		expect(out.bare.status).toBe(401);
		for (const live of [out.front, out.login]) {
			expect(live.status).toBe(200);
			expect(live.cacheControl).toMatch(/no-store|private|no-cache/);
			expect(live.setCookie).toMatch(/^[0-9a-f]{32}=/);
		}
	}, 180_000);

	it('claims the baked super user with a bcrypt hash and refuses a second claim', async () => {
		const PASSWORD = 'c1aim-Passw0rd$`\'"\\';
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const joomla = configure(site);
			await joomla.migrator().runAll();
			const claim = (body: Record<string, unknown>) =>
				site.fetch(
					new Request('https://do.local/__firstrun', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					})
				);
			const bad = await claim({ adminPass: PASSWORD, adminName: 'a<b>' });
			const first = await claim({
				adminPass: PASSWORD,
				adminName: 'owner',
				adminMail: 'owner@joomla.example'
			});
			const firstBody = await first.text();
			const row = site.sql
				.exec('SELECT username, email, password, block FROM jos_users')
				.toArray() as {
				username: string;
				email: string;
				password: string;
				block: number;
			}[];
			const verified = await site.runJson(
				`<?php echo json_encode(['ok' => password_verify(json_decode(${phpQuoted(
					JSON.stringify(PASSWORD)
				)}), ${phpQuoted(row[0]?.password ?? '')})]);`
			);
			const second = await claim({ adminPass: 'another-Passw0rd', adminName: 'owner2' });
			return {
				bad: (await bad.json()) as Record<string, unknown>,
				first: first.status,
				firstBody,
				row,
				verified,
				second: second.status
			};
		});
		expect(out.bad).toMatchObject({ ok: false, error: 'invalid_username' });
		expect(out.first).toBe(200);
		expect(out.firstBody).not.toContain(PASSWORD);
		expect(out.row).toHaveLength(1);
		expect(out.row[0]).toMatchObject({
			username: 'owner',
			email: 'owner@joomla.example',
			block: 0
		});
		expect(out.row[0]?.password).toMatch(/^\$2y\$/);
		expect(out.verified?.['ok']).toBe(true);
		expect(out.second).toBe(409);
	}, 180_000);

	it('drives the Joomla webcron only after a claim, and keeps its key out of the trace', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const joomla = configure(site);
			await joomla.migrator().runAll();
			const real = site as unknown as SitePhpDurableObject;
			const ctx = {
				site: real,
				outcomes: [],
				maxPages: 1,
				held: false
			} as unknown as AlarmContext;
			await joomlaCronPhase(ctx);
			const beforeClaim = real.lastCron;
			await site.fetch(
				new Request('https://do.local/__firstrun', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ adminPass: 'drive-Passw0rd', adminName: 'owner' })
				})
			);
			await real.storage.put('cronLastRunMs', real.nowMs() - 60 * 60 * 1000);
			await joomlaCronPhase(ctx);
			return { beforeClaim, fired: real.lastCron, key: joomlaWebcronKey(real.sql) };
		});
		expect(out.beforeClaim).toBeUndefined();
		expect(out.key).toMatch(/^[0-9a-f]{32}$/);
		expect(out.fired?.value).toMatchObject({ status: 200 });
		expect(JSON.stringify(out.fired)).not.toContain(out.key ?? '');
	}, 180_000);

	it('resets the interpreter when a webcron render throws, so the next request boots its own', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const joomla = configure(site);
			await joomla.migrator().runAll();
			const real = site as unknown as SitePhpDurableObject;
			await site.fetch(
				new Request('https://do.local/__firstrun', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ adminPass: 'drive-Passw0rd', adminName: 'owner' })
				})
			);
			await real.storage.put('cronLastRunMs', real.nowMs() - 60 * 60 * 1000);
			const ctx = {
				site: real,
				outcomes: [],
				maxPages: 1,
				held: false
			} as unknown as AlarmContext;
			const resets = vi.spyOn(real, 'resetPhp');
			vi.spyOn(real, 'runJsonMaybeParked').mockRejectedValueOnce(new Error('render threw'));
			await joomlaCronPhase(ctx);
			return { resets: resets.mock.calls.length, value: real.lastCron?.value };
		});
		expect(out.resets).toBe(1);
		expect(out.value).toEqual({ error: 'render threw' });
	}, 180_000);

	it('signs the claimed owner in through the administrator form and reaches the control panel', async () => {
		const PASSWORD = 'Owner-Passw0rd-1';
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const joomla = configure(site);
			await joomla.migrator().runAll();
			await site.fetch(
				new Request('https://do.local/__firstrun', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ adminPass: PASSWORD, adminName: 'owner' })
				})
			);
			const render = async (
				path: string,
				request: Parameters<typeof joomlaRender>[1] = {}
			): Promise<Record<string, any>> => {
				const host = site as unknown as {
					runJsonMaybeParked(code: string): Promise<Record<string, any>>;
					resetPhp(): void;
				};
				const reply = await host.runJsonMaybeParked(
					joomlaRender(path, { origin: ORIGIN, ...request })
				);
				host.resetPhp();
				return reply;
			};
			const signIn = async (encoding: 'urlencoded' | 'multipart') => {
				const form = await render('/administrator/');
				const session = String(form.setCookie?.[0] ?? '').split(';')[0];
				const token = /<input type="hidden" name="([0-9a-f]{32})" value="1">/.exec(
					String(form.html)
				)?.[1];
				const fields = {
					username: 'owner',
					passwd: PASSWORD,
					option: 'com_login',
					task: 'login',
					return: btoa('index.php'),
					[token ?? 'missing']: '1'
				};
				const posted =
					encoding === 'urlencoded'
						? {
								contentType: 'application/x-www-form-urlencoded',
								body: new URLSearchParams(fields).toString()
							}
						: multipartBody(fields, {
								field: 'probe',
								name: 'probe.txt',
								type: 'text/plain',
								bytes: new TextEncoder().encode('x')
							});
				const login = await render('/administrator/index.php', {
					method: 'POST',
					...posted,
					cookie: session
				});
				const cookie = String(login.setCookie?.[0] ?? session).split(';')[0];
				const panel = await render('/administrator/index.php', { cookie });
				return { token, session, login, panel };
			};
			return { urlencoded: await signIn('urlencoded'), multipart: await signIn('multipart') };
		});
		for (const run of [out.urlencoded, out.multipart]) {
			expect(run.token).toBeDefined();
			expect(run.session).toMatch(/^[0-9a-f]{32}=/);
			expect(run.login.error, String(run.login.at)).toBeUndefined();
			expect([302, 303]).toContain(run.login.status);
			expect(String(run.login.location)).toContain('/administrator/index.php');
			expect(run.panel.status).toBe(200);
			expect(String(run.panel.html)).toContain('com_cpanel');
			expect(String(run.panel.html)).not.toContain('name="passwd"');
		}
	}, 180_000);
});

describe('the Joomla boot plan', () => {
	it('plans a plain boot and says what an image would need', async () => {
		const plan = await inObject(freshSite(), async (site: ServeDo) => {
			configure(site);
			return planBootImage(site as any);
		});
		expect(plan.reason).toContain('configuration.php');
		expect(plan.index).toBeUndefined();
	});

	it('defines the Joomla cache root before the bootstrap can define its own', () => {
		const php = joomlaRender('/');
		const define = php.indexOf("define('JPATH_CACHE', '/tmp/joomla-cache')");
		expect(define).toBeGreaterThan(-1);
		expect(define).toBeLessThan(php.indexOf('require $cfwRoot . $cfwScript'));
	});
});
