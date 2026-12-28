import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { e2eGate, ENDPOINT } from './helpers/endpoint';
import {
	migrate,
	newSiteName,
	prefill,
	provision,
	transportFor,
	type Transport
} from './helpers/lifecycle';
import { saveNode } from './helpers/operate';

/**
 * The identity fence against a booted Drupal: real sign-in, sign-out, a block and a role change,
 * each one checked at the very next request that carries the session it ends.
 *
 * Every write goes through Drupal's own forms (`/user/login`, `/user/logout`, the admin people
 * and user edit forms), so the statements the identity classifier sees are the ones Drupal sends.
 * Nothing here issues SQL. The integration project stubs the interpreter, so this runs on the e2e
 * lane against a live `wrangler dev`, the only place a real sign-in can happen.
 *
 *   bun run test:e2e -- tests/e2e/identity-fence.spec.ts --reporter=verbose
 *
 * The run also prints one `[identity-fence]` JSON line with the numbers: the identity and plan tier
 * per request, the save's publish cost, and the plan fence drop counts from `/serve-stats`.
 */

const skip = await e2eGate();

const site = newSiteName('fence');
const ADMIN = 'admin';
const ADMIN_PASS = 'browser-lane-pw';
const USER_PASS = `pw-${crypto.randomUUID()}`;
const ROLE = 'fence_editor';
const PLAN_TTL_WAIT_MS = 65_000;
const VIEWS = 10;

let t: Transport;
const numbers: Record<string, unknown> = {};

type Jar = Map<string, string>;

type Account = { jar?: Jar; uid?: string };

type Visit = {
	status: number;
	plan: string | null;
	cache: string | null;
	identity: string | null;
	roles: string | null;
	workerMs: string | null;
	loggedIn: boolean;
	body: string;
};

const decode = (s: string): string =>
	s
		.replace(/&amp;/g, '&')
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>');

const attrOf = (tag: string, name: string): string | undefined => {
	const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag);
	return m === null ? undefined : decode(m[1] ?? '');
};

/** keeps the cookies a reply sets; a max-age of 0 or an empty value deletes one */
function absorb(jar: Jar, res: Response): void {
	for (const line of res.headers.getSetCookie()) {
		const [pair = '', ...attrs] = line.split(';');
		const eq = pair.indexOf('=');
		const name = pair.slice(0, eq).trim();
		const value = pair.slice(eq + 1).trim();
		const ended = value === '' || attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
		if (ended) jar.delete(name);
		else jar.set(name, value);
	}
}

const cookieOf = (jar: Jar | undefined): Record<string, string> =>
	jar === undefined || jar.size === 0
		? {}
		: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };

/** the fields of one Drupal form, as a browser would send them; a checkbox or radio only when checked */
function formFields(html: string, formId: string): Record<string, string> {
	const chunk = html
		.split(/<form\b/i)
		.find((c) => c.includes(`name="form_id" value="${formId}"`));
	if (chunk === undefined) throw new Error(`form ${formId} is not on the page`);
	const end = chunk.search(/<\/form>/i);
	const body = end < 0 ? chunk : chunk.slice(0, end);
	const fields: Record<string, string> = {};
	for (const tag of body.match(/<input\b[^>]*>/gi) ?? []) {
		const name = attrOf(tag, 'name');
		if (name === undefined) continue;
		const type = (attrOf(tag, 'type') ?? 'text').toLowerCase();
		if (['submit', 'button', 'image', 'file'].includes(type)) continue;
		if ((type === 'checkbox' || type === 'radio') && !/\schecked\b/i.test(tag)) continue;
		fields[name] = attrOf(tag, 'value') ?? '';
	}
	for (const m of body.matchAll(/<textarea\b[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/textarea>/gi)) {
		fields[decode(m[1] ?? '')] = decode(m[2] ?? '');
	}
	for (const m of body.matchAll(/<select\b[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/gi)) {
		const options = [...(m[2] ?? '').matchAll(/<option\b([^>]*)>/gi)];
		const pick = options.find((o) => /\sselected\b/i.test(o[1] ?? '')) ?? options[0];
		if (pick !== undefined)
			fields[decode(m[1] ?? '')] = attrOf(`<o ${pick[1]}>`, 'value') ?? '';
	}
	return fields;
}

/** GETs a Drupal page as the jar's visitor and returns the form's fields for a later POST */
async function formOn(
	path: string,
	jar: Jar | undefined,
	formId: string
): Promise<Record<string, string>> {
	// a cold page answers 5xx while its render fills; a form only exists in the 200
	let res = await t(path, { headers: cookieOf(jar), redirect: 'manual' });
	for (let i = 0; i < 60 && res.status >= 500; i++) {
		await new Promise((r) => setTimeout(r, 2000));
		res = await t(path, { headers: cookieOf(jar), redirect: 'manual' });
	}
	if (jar !== undefined) absorb(jar, res);
	const html = await res.text();
	if (res.status >= 400) throw new Error(`${path} answered ${res.status}: ${html.slice(0, 200)}`);
	return formFields(html, formId);
}

/** POSTs a form as the jar's visitor; the reply's cookies are kept, the redirect is not followed */
async function submit(
	path: string,
	jar: Jar | undefined,
	fields: Record<string, string>
): Promise<Response> {
	const res = await t(path, {
		method: 'POST',
		headers: { ...cookieOf(jar), 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(fields).toString(),
		redirect: 'manual'
	});
	if (jar !== undefined) absorb(jar, res);
	return res;
}

/** one page view as the jar's visitor, with the headers the plan tier and identity report */
async function visit(jar: Jar | undefined, path = '/'): Promise<Visit> {
	const res = await t(path, { headers: cookieOf(jar), redirect: 'manual' });
	if (jar !== undefined) absorb(jar, res);
	const body = await res.text();
	return {
		status: res.status,
		plan: res.headers.get('x-cfw-plan'),
		cache: res.headers.get('x-cfw-cache'),
		identity: res.headers.get('x-cfw-identity'),
		roles: res.headers.get('x-cfw-roles'),
		workerMs: res.headers.get('x-worker-ms'),
		loggedIn: /user-logged-in/.test(body),
		body
	};
}

/** Drupal's own login form, as a browser sends it */
async function signIn(name: string, pass: string): Promise<Jar> {
	const jar: Jar = new Map();
	const fields = await formOn('/user/login', jar, 'user_login_form');
	fields.name = name;
	fields.pass = pass;
	fields.op = 'Log in';
	const res = await submit('/user/login', jar, fields);
	const page = await res.text();
	const messages = /class="[^"]*messages[^"]*"[^>]*>([\s\S]{0,600})/.exec(page)?.[1] ?? '';
	const said = messages
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	expect(res.status, `login reply ${res.status}: ${said}`).toBeGreaterThanOrEqual(300);
	expect(res.status).toBeLessThan(400);
	const after = await visit(jar, '/');
	expect(after.loggedIn, `${name} is signed in after the form`).toBe(true);
	return jar;
}

/** the account of a name on the people list, from the link Drupal renders for it */
async function uidOf(name: string, jar: Jar): Promise<string> {
	const res = await t(`/admin/people?user=${encodeURIComponent(name)}`, {
		headers: cookieOf(jar),
		redirect: 'manual'
	});
	const html = await res.text();
	const m =
		new RegExp(`/user/(\\d+)[^"]*"[^>]*>\\s*${name}\\s*<`).exec(html) ??
		/\/user\/(\d+)\/edit/.exec(html);
	if (m === null) throw new Error(`no account link for ${name} on the people list`);
	return m[1] ?? '';
}

/** the admin's sign-out path: the logout link Drupal puts on a signed-in page, token and all */
async function logoutPath(jar: Jar): Promise<string> {
	const res = await t('/', { headers: cookieOf(jar), redirect: 'manual' });
	const html = await res.text();
	const m = /href="(\/user\/logout[^"]*)"/.exec(html);
	if (m === null) throw new Error('no logout link on a signed-in page');
	return decode(m[1] ?? '');
}

/** waits out the plan lifetime, in steps short enough that a stalled wait shows in the log */
async function waitPlanExpiry(): Promise<void> {
	const until = Date.now() + PLAN_TTL_WAIT_MS;
	while (Date.now() < until) await new Promise((r) => setTimeout(r, 5000));
}

describe.skipIf(skip)(`the identity fence on a booted site at ${ENDPOINT} (site ${site})`, () => {
	let admin: Jar;
	const users: Record<'alice' | 'bob' | 'carol', Account> = {
		alice: {},
		bob: {},
		carol: {}
	};

	beforeAll(async () => {
		t = transportFor(ENDPOINT, site);
		await provision(t);
		await migrate(t);
		numbers.rowsTodayBeforeClaim = (
			(await (await t('/serve-stats')).json()) as Record<string, unknown>
		).rowsToday;
		await prefill(t);
		// a claim answers `rebuilding` or `busy` while its container job runs, and a POST that outlives
		// the transport's 120 s abort is not replayed by it; force=1 makes the retry safe
		const body = JSON.stringify({
			siteName: 'Identity Fence E2E',
			adminName: ADMIN,
			adminMail: 'admin@example.invalid',
			adminPass: ADMIN_PASS,
			timezone: 'UTC'
		});
		const claim = async (): Promise<{ ok?: boolean; error?: string }> => {
			try {
				const res = await t('/firstrun?force=1', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body
				});
				return (await res.json()) as { ok?: boolean; error?: string };
			} catch {
				return { ok: false, error: 'rebuilding' };
			}
		};
		let configured = await claim();
		for (
			let i = 0;
			i < 30 && (configured.error === 'rebuilding' || configured.error === 'busy');
			i++
		) {
			await new Promise((r) => setTimeout(r, 2000));
			configured = await claim();
		}
		expect(configured.ok, JSON.stringify(configured).slice(0, 300)).toBe(true);
		admin = await signIn(ADMIN, ADMIN_PASS);
	}, 900_000);

	it('1. creates the role and the three accounts through the admin forms', async () => {
		const role = await formOn('/admin/people/roles/add', admin, 'user_role_form');
		role.label = 'Fence editor';
		role.id = ROLE;
		role.op = 'Save';
		const made = await submit('/admin/people/roles/add', admin, role);
		expect(made.status).toBeLessThan(400);

		for (const name of Object.keys(users) as (keyof typeof users)[]) {
			const f = await formOn('/admin/people/create', admin, 'user_register_form');
			f.name = name;
			f.mail = `${name}@example.invalid`;
			f['pass[pass1]'] = USER_PASS;
			f['pass[pass2]'] = USER_PASS;
			f.status = '1';
			f.op = 'Create new account';
			const res = await submit('/admin/people/create', admin, f);
			expect(res.status, `${name} created`).toBeLessThan(400);
			users[name] = { uid: await uidOf(name, admin) };
		}
		numbers.uids = Object.fromEntries(Object.entries(users).map(([n, u]) => [n, u.uid]));
	}, 300_000);

	it('2. sign-in, ten page views, then sign-out: the next request is anonymous', async () => {
		const jar = await signIn('alice', USER_PASS);
		users.alice.jar = jar;
		const views: Visit[] = [];
		for (let i = 0; i < VIEWS; i++) views.push(await visit(jar, '/'));
		const logout = await logoutPath(jar);
		const out = await submit(logout, jar, {});
		expect(out.status).toBeLessThan(400);
		const next = await visit(jar, '/');
		expect(next.loggedIn, 'the signed-out cookie sees no account').toBe(false);
		numbers.alice = {
			views: views.map((v) => ({ plan: v.plan, identity: v.identity, loggedIn: v.loggedIn })),
			afterSignOut: { plan: next.plan, identity: next.identity, loggedIn: next.loggedIn },
			signOutMs: out.headers.get('x-worker-ms')
		};
	}, 300_000);

	it('3. a block is refused at the next request carrying the blocked session', async () => {
		const jar = await signIn('bob', USER_PASS);
		users.bob.jar = jar;
		const views: Visit[] = [];
		for (let i = 0; i < VIEWS; i++) views.push(await visit(jar, '/'));
		const edit = await formOn(`/user/${users.bob.uid}/edit`, admin, 'user_form');
		edit.status = '0';
		edit.op = 'Save';
		const saved = await submit(`/user/${users.bob.uid}/edit`, admin, edit);
		expect(saved.status).toBeLessThan(400);
		const next = await visit(jar, '/');
		expect(next.loggedIn, 'the blocked account is not signed in').toBe(false);
		numbers.bob = {
			views: views.map((v) => ({ plan: v.plan, identity: v.identity, loggedIn: v.loggedIn })),
			afterBlock: { plan: next.plan, identity: next.identity, loggedIn: next.loggedIn }
		};
	}, 300_000);

	it('4. a role change is in force at the next request carrying the session', async () => {
		const jar = await signIn('carol', USER_PASS);
		users.carol.jar = jar;
		const before: Visit[] = [];
		for (let i = 0; i < VIEWS; i++) before.push(await visit(jar, '/'));
		const edit = await formOn(`/user/${users.carol.uid}/edit`, admin, 'user_form');
		edit[`roles[${ROLE}]`] = ROLE;
		edit.op = 'Save';
		const saved = await submit(`/user/${users.carol.uid}/edit`, admin, edit);
		expect(saved.status).toBeLessThan(400);
		const next = await visit(jar, '/');
		expect(next.loggedIn).toBe(true);
		if (next.roles !== null) expect(next.roles).toContain(ROLE);
		numbers.carol = {
			views: before.map((v) => ({ plan: v.plan, identity: v.identity, roles: v.roles })),
			afterRoleChange: { plan: next.plan, identity: next.identity, roles: next.roles }
		};
	}, 300_000);

	it('5. a save reports its wall time, and the fence drops are on /serve-stats', async () => {
		const saved = await saveNode(t, { title: 'Identity fence probe', body: 'fence body' });
		expect(saved.ok).toBe(true);
		const body = (await (await t('/serve-stats')).json()) as Record<string, unknown>;
		expect(body.edgePlanFenceDrops).toBeDefined();
		numbers.save = {
			wallMs: (saved as { wallMs?: number }).wallMs,
			rowsBefore: saved.cfwPageRowsBefore,
			rowsAfter: saved.cfwPageRowsAfter,
			generationBefore: saved.generationBefore,
			generationAfter: saved.generationAfter,
			edgePlanFenceDrops: body.edgePlanFenceDrops
		};
	}, 300_000);

	it('6. a renewal from the fence, idle and with a render in flight', async () => {
		const jar = users.carol.jar;
		expect(jar).toBeDefined();
		await waitPlanExpiry();
		const idle = await visit(jar, '/');
		await waitPlanExpiry();
		const cold = visit(undefined, `/user/login?fence-cold=${crypto.randomUUID()}`);
		const busy = await visit(jar, '/');
		await cold;
		numbers.renewal = {
			idle: { plan: idle.plan, workerMs: idle.workerMs },
			withRenderInFlight: { plan: busy.plan, workerMs: busy.workerMs },
			n: 1
		};
	}, 600_000);

	afterAll(() => {
		console.log(`[identity-fence] ${JSON.stringify(numbers)}`);
	});
});
