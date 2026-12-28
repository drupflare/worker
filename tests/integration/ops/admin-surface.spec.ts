import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ADMIN_COOKIE } from '../../../src/ops/owner/admin-session';
import worker, { routeTable } from '../../../src/site';
import { LOGIN_PATH, LOGOUT_PATH, OPERATE_ACTIONS, SURFACE_PREFIX } from '../../../src/ui/admin';

/**
 * The recovery page and its retired addresses, driven through the front worker.
 *
 * The page proxies owner routes and redirects the pages it replaced, and a renderer test cannot see a
 * field-name mismatch in the proxy or a redirect the router never reaches. So these go through
 * `worker.fetch`, the same path a browser takes.
 */

const DIAG = { ...env, PW_DIAGNOSTICS: '1' } as unknown as typeof env;

/** what the spy object accepts as this site's owner token */
const TOKEN = 'owner-token-for-the-spy';

/** a namespace that records what the pages asked it for and answers each route plausibly */
function objectSpy(answers: Record<string, unknown> = {}) {
	const seen: URL[] = [];
	const auth: (string | null)[] = [];
	return {
		seen,
		auth,
		namespace: {
			idFromName: (name: string) => ({ name, toString: () => name }),
			newUniqueId: () => ({ toString: () => 'unique' }),
			get: () => ({
				fetch: async (r: Request) => {
					const url = new URL(r.url);
					seen.push(url);
					auth.push(r.headers.get('authorization'));
					if (url.pathname === '/__ownercheck') {
						return new Response(null, {
							status: r.headers.get('authorization') === `Bearer ${TOKEN}` ? 200 : 401
						});
					}
					return Response.json(answers[url.pathname] ?? {});
				}
			})
		}
	};
}

type PageOptions = {
	overrides?: Record<string, unknown>;
	/** omitted means an operator who has not signed in */
	token?: string | null;
	method?: string;
	body?: string;
};

async function page(path: string, namespace: unknown, options: PageOptions = {}) {
	const { overrides = {}, token = TOKEN, method = 'GET', body } = options;
	const headers: Record<string, string> = {};
	if (token !== null) headers.cookie = `${ADMIN_COOKIE}=${encodeURIComponent(token)}`;
	if (body !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://cfw.local${path}`, { method, headers, body }),
		{ ...DIAG, SITE: namespace, ...overrides } as unknown as typeof env,
		ctx
	);
	const text = await res.text();
	await waitOnExecutionContext(ctx);
	return {
		status: res.status,
		body: text,
		location: res.headers.get('location'),
		setCookie: res.headers.get('set-cookie')
	};
}

const signIn = (next: string) =>
	page(LOGIN_PATH, objectSpy().namespace, {
		token: null,
		method: 'POST',
		body: new URLSearchParams({ token: TOKEN, next }).toString()
	});

describe('the recovery page answers', () => {
	it('renders HTML, and asks the object as the owner', async () => {
		const spy = objectSpy({ '/__git': { ok: true, remotes: [] } });
		const out = await page(SURFACE_PREFIX, spy.namespace);
		expect(out.status).toBe(200);
		expect(out.body).toContain('<!doctype html>');
		for (const path of ['/__health', '/__updb', '/__git']) {
			const asked = spy.seen.findIndex((u) => u.pathname === path);
			expect(asked, path).toBeGreaterThanOrEqual(0);
			expect(spy.auth[asked], path).toBe(`Bearer ${TOKEN}`);
		}
	});

	it('reads the health the object reports', async () => {
		const spy = objectSpy({ '/__health': { quarantined: true } });
		const out = await page(SURFACE_PREFIX, spy.namespace);
		expect(out.body).toContain('The site is paused after repeated failures.');
	});

	it('says a connected repository needs attention when the object reports an error', async () => {
		const spy = objectSpy({
			'/__git': { ok: true, remotes: [{ id: 'a', lastError: 'checkout failed' }] }
		});
		const out = await page(SURFACE_PREFIX, spy.namespace);
		expect(out.body).toContain('A connected repository has an error.');
	});

	it('still renders when the object will not answer', async () => {
		const dead = {
			idFromName: (name: string) => ({ name, toString: () => name }),
			newUniqueId: () => ({ toString: () => 'unique' }),
			get: () => ({
				fetch: async (r: Request) => {
					if (new URL(r.url).pathname === '/__ownercheck') {
						return new Response(null, {
							status: r.headers.get('authorization') === `Bearer ${TOKEN}` ? 200 : 401
						});
					}
					throw new Error('object unavailable');
				}
			})
		};
		const out = await page(SURFACE_PREFIX, dead);
		expect(out.status).toBe(200);
		expect(out.body).toContain('<!doctype html>');
	});

	it('links to the CMS admin of the CMS the site runs', async () => {
		const out = await page(SURFACE_PREFIX, objectSpy().namespace, {
			overrides: { CMS: 'wordpress' }
		});
		expect(out.body).toContain('href="/wp-admin/"');
	});
});

/**
 * The credential. `PW_DIAGNOSTICS=1` is one boolean that also opens `/sql` and `/php`, so the page
 * that installs code and restores a database cannot sit behind it.
 */
describe('the recovery page takes the owner token', () => {
	it('redirects an operator who has not signed in, and brings them back', async () => {
		const out = await page(SURFACE_PREFIX, objectSpy().namespace, { token: null });
		expect(out.status).toBe(302);
		expect(out.location).toContain(LOGIN_PATH);
		expect(out.location).toContain(encodeURIComponent(SURFACE_PREFIX));
	});

	it('refuses a cookie carrying the wrong token', async () => {
		const out = await page(SURFACE_PREFIX, objectSpy().namespace, { token: 'not-the-token' });
		expect(out.status).toBe(302);
	});

	it('is not opened by PW_DIAGNOSTICS, which opens everything else', async () => {
		const out = await page(SURFACE_PREFIX, objectSpy().namespace, {
			token: null,
			overrides: { PW_DIAGNOSTICS: '1' }
		});
		expect(out.status).toBe(302);
	});

	it('signs in with the token and hands back a cookie a script cannot read', async () => {
		const out = await signIn(`${SURFACE_PREFIX}`);
		expect(out.status).toBe(303);
		expect(out.location).toBe(SURFACE_PREFIX);
		expect(out.setCookie).toContain(`${ADMIN_COOKIE}=`);
		expect(out.setCookie).toContain('HttpOnly');
		// the CSRF defence, and it is load-bearing: `/install` acts on a GET
		expect(out.setCookie).toContain('SameSite=Strict');
		expect(out.setCookie).toContain('Secure');
	});

	it('refuses the wrong token and sets no cookie', async () => {
		const out = await page(LOGIN_PATH, objectSpy().namespace, {
			token: null,
			method: 'POST',
			body: new URLSearchParams({ token: 'wrong' }).toString()
		});
		expect(out.status).toBe(401);
		expect(out.setCookie).toBeNull();
		expect(out.body).toContain('owner token');
	});

	it('renders the form to a browser that has not signed in', async () => {
		const out = await page(LOGIN_PATH, objectSpy().namespace, { token: null });
		expect(out.status).toBe(200);
		expect(out.body).toContain('<form method="POST"');
		expect(out.body).not.toContain('<nav');
	});

	it('returns to a same-site page after sign-in, including each CMS admin', async () => {
		for (const next of [
			`${SURFACE_PREFIX}`,
			'/admin/config/drupflare/code',
			'/wp-admin/admin.php?page=drupflare-mail',
			'/administrator/index.php'
		]) {
			const out = await signIn(next);
			expect(out.status, next).toBe(303);
			expect(out.location, next).toBe(next);
		}
	});

	it('will not forward to another origin or to a page outside the site', async () => {
		for (const next of [
			'https://evil.example/',
			'//evil.example',
			'/\\evil.example',
			'/user/1',
			'/administratorx/evil',
			'/admin/x\r\nSet-Cookie: x=1',
			'/admin/x y',
			'/admin/x\ty',
			'/admin/x\u00a0y',
			'/admin/x\u007fy'
		]) {
			const out = await signIn(next);
			expect(out.status, JSON.stringify(next)).toBe(303);
			expect(out.location, JSON.stringify(next)).toBe(SURFACE_PREFIX);
		}
	});

	it('signs out by expiring the cookie', async () => {
		const out = await page(LOGOUT_PATH, objectSpy().namespace);
		expect(out.status).toBe(303);
		expect(out.location).toBe(LOGIN_PATH);
		expect(out.setCookie).toContain('Max-Age=0');
	});

	it('lets a bearer token in, so a script does not need a browser', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`https://cfw.local${SURFACE_PREFIX}`, {
				headers: { authorization: `Bearer ${TOKEN}` }
			}),
			{ ...env, PW_DIAGNOSTICS: '0', SITE: objectSpy().namespace } as unknown as typeof env,
			ctx
		);
		const body = await res.text();
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(body).toContain('<!doctype html>');
	});
});

/**
 * The pages the recovery page replaced. A retired address answers before the credential check and
 * before the object is asked, so a stale bookmark costs nothing and reveals nothing.
 */
describe('retired pages send the browser to the CMS screen', () => {
	it.each([
		['extend', '/admin/modules/drupflare', '/wp-admin/admin.php?page=drupflare-packages'],
		['git', '/admin/config/drupflare/code', '/wp-admin/admin.php?page=drupflare-code'],
		['deploy', '/admin/config/drupflare/mail', '/wp-admin/admin.php?page=drupflare-mail'],
		['access', '/admin/config/drupflare/sign-in', SURFACE_PREFIX],
		['commands', '/admin/config/development/drupflare-ops', SURFACE_PREFIX],
		['operate', SURFACE_PREFIX, SURFACE_PREFIX]
	])('/_cfw/%s goes to the Drupal and WordPress screens', async (name, drupal, wordpress) => {
		const spy = objectSpy();
		const d = await page(`${SURFACE_PREFIX}/${name}`, spy.namespace, {
			token: null,
			overrides: { CMS: 'drupal' }
		});
		expect(d.status, name).toBe(302);
		expect(d.location, name).toBe(drupal);

		const w = await page(`${SURFACE_PREFIX}/${name}`, spy.namespace, {
			token: null,
			overrides: { CMS: 'wordpress' }
		});
		expect(w.location, name).toBe(wordpress);
		expect(spy.seen, 'a retired page asked the object').toHaveLength(0);
	});

	it('sends a Joomla screen it lacks, or no CMS name, to the recovery page', async () => {
		for (const [name, CMS] of [
			['extend', 'joomla'],
			['git', 'unknown']
		]) {
			const out = await page(`${SURFACE_PREFIX}/${name}`, objectSpy().namespace, {
				overrides: { CMS }
			});
			expect(out.location, CMS).toBe(SURFACE_PREFIX);
		}
	});
});

describe('the recovery page reaches what it offers', () => {
	it('offers only paths that are owner-reachable and mapped', () => {
		const table = routeTable();
		for (const action of OPERATE_ACTIONS) {
			expect(table.owner.has(action.path), `${action.path} is not owner-reachable`).toBe(
				true
			);
			expect(
				table.doRoute[action.path],
				`${action.path} has no DO_ROUTE entry, so the button is a 404`
			).toBeTypeOf('string');
		}
	});

	// the backup story. Named explicitly because the general assertion above would still pass if
	// they were quietly dropped from the page
	it.each(['/pitr', '/export'])('%s is owner-reachable, not diagnostic-only', (p) => {
		expect(routeTable().owner.has(p)).toBe(true);
	});

	// THE OTHER HALF, and it is the control that gives the line above its meaning. `/sql` runs
	// arbitrary SQL, so it is not an owner route.
	it('/sql stays diagnostic-only, so the owner tier did not widen', () => {
		expect(routeTable().owner.has('/sql')).toBe(false);
	});

	it('is an owner route, not a diagnostic one, and so is every retired address', () => {
		const table = routeTable();
		expect(table.owner.has(SURFACE_PREFIX)).toBe(true);
		expect(table.diagnostic.has(SURFACE_PREFIX)).toBe(false);
		expect(table.owner.has(`${SURFACE_PREFIX}/git`)).toBe(true);
	});
});
