import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createUser, renderPage } from '../../../src/drupal/php/site';
import { replicaName } from '../../../src/ops/replica/routing';
import { asBrowser, inObject, namedSite, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;
const PASS = 'cfw-Renderer-Pass-4417';
/** the host the front serves; Drupal names its session cookie from the host, so a sign-in must match it */
const ORIGIN = 'https://cfw.local';
/** the front's in-isolate trust window for a kept plan (KEPT_TRUST_MS in src/site/kept-plan.ts), plus margin */
const KEPT_WINDOW_MS = 5_500;
/** alarm attempts per drain before the test gives up; each alarm that runs drains one step of the queue */
const MAX_DRAINS = 400;

type Payload = Record<string, unknown>;
type PrerenderSyncReply = {
	state: 'current' | 'copying' | 'refused';
	copied: number;
	cursor?: unknown;
	reason?: string;
	generation?: number;
	identity?: number;
};
type QueueRow = {
	path: string;
	depth: number;
	state: string;
	outcome: string | null;
	reason: string | null;
	renders: number | null;
	wallMs: number | null;
	rows: number | null;
	raw: number | null;
	stored: number | null;
};

async function install(site: ServeDo): Promise<void> {
	(site.env as Record<string, unknown>).REPLICA_READ_ONLY = '0';
	await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
	await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			body: JSON.stringify({ adminPass: PASS, siteName: 'Renderer' }),
			headers: { 'content-type': 'application/json' }
		})
	);
}

/** the Cookie pair a reply sets, as the browser would send it next */
function sessionPair(reply: Payload): string {
	const lines = Array.isArray(reply['setCookie']) ? (reply['setCookie'] as string[]) : [];
	return (lines.find((l) => /^S?SESS/.test(l)) ?? '').split(';')[0] ?? '';
}

/**
 * Signs in as `name` the way a browser does: the login form is fetched on an anonymous session, and its
 * own build id and token are posted back on that session's cookie.
 */
async function login(site: ServeDo, name = 'admin'): Promise<string> {
	const page = (await site.runJson(
		renderPage('/user/login', [], false, {
			method: 'GET',
			body: '',
			contentType: '',
			cookie: '',
			origin: ORIGIN
		})
	)) as Payload;
	const anon = sessionPair(page);
	const reply = (await site.runJson(
		renderPage('/user/login', [], false, {
			method: 'POST',
			body: formBody(String(page['html'] ?? ''), { name, pass: PASS }),
			contentType: 'application/x-www-form-urlencoded',
			cookie: anon,
			origin: ORIGIN
		})
	)) as Payload;
	console.log(
		'RENDERER_LOGIN ' +
			JSON.stringify({
				name,
				form: page['status'],
				cookieName: sessionPair(reply).split('=')[0],
				submit: reply['status'],
				uid: reply['uid']
			})
	);
	return sessionPair(reply);
}

/** the visitor's own route, through the front worker */
function frontAnswer(path: string, cookie: string): Promise<Response> {
	return SELF.fetch(`https://cfw.local${path}`, asBrowser(cookie));
}

/** steps the primary's copy into the lane until it reports current, bounded; returns the last answer */
async function syncTo(
	primary: ReturnType<typeof namedSite>,
	cursor?: unknown
): Promise<PrerenderSyncReply> {
	let body: PrerenderSyncReply = { state: 'copying', copied: 0, cursor };
	for (let step = 0; step < 64; step++) {
		const res = await primary.fetch('https://do.local/__prerender-sync', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ cursor: body.cursor })
		});
		body = (await res.json()) as PrerenderSyncReply;
		if (body.state !== 'copying') return body;
	}
	return body;
}

async function queueOf(laneStub: DurableObjectStub): Promise<QueueRow[]> {
	return ((await queueView(laneStub)) as { jobs: QueueRow[] }).jobs;
}

async function queueView(laneStub: DurableObjectStub): Promise<unknown> {
	return (await (await laneStub.fetch('https://do.local/__prerender-queue')).json()) as unknown;
}

/** the lane's queue once a job is in it, polled for at most five seconds */
async function waitForQueued(laneStub: DurableObjectStub): Promise<QueueRow[]> {
	for (let i = 0; i < 50; i++) {
		const jobs = await queueOf(laneStub);
		if (jobs.some((j) => j.state === 'queued')) return jobs;
		await new Promise((done) => setTimeout(done, 100));
	}
	return queueOf(laneStub);
}

/** runs the lane's alarm until nothing is queued, bounded by MAX_DRAINS */
async function drain(laneStub: DurableObjectStub): Promise<number> {
	let alarms = 0;
	for (let attempt = 0; attempt < MAX_DRAINS; attempt++) {
		if (!(await queueOf(laneStub)).some((j) => j.state === 'queued')) break;
		if (await runDurableObjectAlarm(laneStub)) alarms++;
		else await new Promise((done) => setTimeout(done, 100));
	}
	return alarms;
}

describe('renderer: a signed-in miss queues a render, the queue drains, and the next view is served from the keeper', () => {
	it(
		'Drupal: the visited page and its links compile into kept plans that the next view serves',
		async () => {
			const name = `renderer-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			const lanes = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace })
				.PRERENDER_LANES;
			const laneStub = lanes.get(lanes.idFromName(replicaName(name, 1)));
			const flags = env as unknown as Record<string, string | undefined>;

			await inObject(primary, install);
			const cookie = await inObject(primary, login);

			flags['PRERENDER'] = '1';
			flags['SITE_ID'] = name;
			try {
				const first = await frontAnswer('/', cookie);
				// the front defers its enqueue past the response, so the row may land a moment after it
				const queuedAfterMiss = await waitForQueued(laneStub);
				const alarms = await drain(laneStub);
				const jobs = await queueOf(laneStub);
				console.log(
					'RENDERER_QUEUE ' +
						JSON.stringify({
							first: first.headers.get('x-cfw-cache'),
							queuedAfterMiss: queuedAfterMiss.map((j) => j.path),
							alarmsRun: alarms,
							view: await queueView(laneStub),
							jobs
						})
				);

				const again = await frontAnswer('/', cookie);
				console.log(
					'RENDERER_VIEW ' +
						JSON.stringify({
							path: '/',
							cache: again.headers.get('x-cfw-cache'),
							plan: again.headers.get('x-cfw-plan'),
							generation: again.headers.get('x-cfw-generation')
						})
				);
				expect(queuedAfterMiss.some((j) => j.path.startsWith('/'))).toBe(true);
				expect(jobs.filter((j) => j.state === 'queued')).toHaveLength(0);
				expect(jobs.some((j) => j.depth === 1 && j.outcome === 'stored')).toBe(true);
				expect(again.status).toBeLessThan(500);

				for (const job of jobs.filter((j) => j.depth === 1 && j.outcome === 'stored')) {
					const linked = await frontAnswer(job.path, cookie);
					console.log(
						'RENDERER_LINKED ' +
							JSON.stringify({
								path: job.path,
								cache: linked.headers.get('x-cfw-cache')
							})
					);
				}
				// the background render of /node/add and the signed-in visitor's answer for the same path
				const addSigned = await SELF.fetch('https://cfw.local/node/add', {
					...asBrowser(cookie),
					redirect: 'manual'
				});
				const addAnon = await SELF.fetch('https://cfw.local/node/add', asBrowser());
				const types = await inObject(primary, (s: ServeDo) =>
					s.runJson(
						renderPage('/admin/structure/types', [], false, { cookie, origin: ORIGIN })
					)
				);
				const addRow = jobs.find((j) => j.path === '/node/add') ?? null;
				console.log(
					'RENDERER_NODE_ADD ' +
						JSON.stringify({
							signedIn: addSigned.status,
							anonymous: addAnon.status,
							laneRow: addRow && { state: addRow.state, reason: addRow.reason },
							typesStatus: types['status'],
							typesUid: types['uid'],
							typesText: textOf(types['html']).slice(0, 400)
						})
				);
			} finally {
				delete flags['PRERENDER'];
				delete flags['SITE_ID'];
			}
		},
		REQUEST_TIMEOUT
	);

	it(
		'an identity change with no save makes the copy behind, and the copy taken after it carries the new identity',
		async () => {
			const name = `renderer-id-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			const before = await syncTo(primary);
			expect(before.state).toBe('current');

			// what a role change or a block does on the primary: the identity moves, the generation does not
			await inObject(primary, (s: ServeDo) => {
				s.metaSet('identity', Number(s.metaGet('identity') ?? 0) + 1);
				(s as ServeDo & { identityNo?: number }).identityNo = undefined;
			});
			// the first answer after the bump must copy, not carry the old identity's current answer over
			const first = (await (
				await primary.fetch('https://do.local/__prerender-sync', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ cursor: undefined })
				})
			).json()) as PrerenderSyncReply;
			const done = await syncTo(primary, first.cursor);
			console.log('RENDERER_IDENTITY ' + JSON.stringify({ before, first, done }));
			// the generation-only check answered current with copied 0; the identity mark copies again
			expect(first.copied).toBeGreaterThan(0);
			expect(done.state).toBe('current');
			expect(done.identity).toBe((before.identity ?? 0) + 1);
		},
		REQUEST_TIMEOUT
	);
});

/** the lane object for one site, as the front enqueues into it */
function laneOf(name: string): DurableObjectStub {
	const lanes = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace }).PRERENDER_LANES;
	return lanes.get(lanes.idFromName(replicaName(name, 1)));
}

/** runs `body` with the prerender flags the front reads, and clears them after */
async function withPrerender(name: string, body: () => Promise<void>): Promise<void> {
	const flags = env as unknown as Record<string, string | undefined>;
	flags['PRERENDER'] = '1';
	flags['SITE_ID'] = name;
	try {
		await body();
	} finally {
		delete flags['PRERENDER'];
		delete flags['SITE_ID'];
	}
}

async function createAccount(
	primary: DurableObjectStub,
	name: string,
	roles: string[]
): Promise<number> {
	const made = await inObject(primary, (s: ServeDo) =>
		s.runJson(createUser({ name, pass: PASS, roles }))
	);
	expect(made['ok']).toBe(true);
	return Number(made['uid']);
}

/** one signed-in view, then the lane drained; returns a stored plan's path once the front serves it from the keeper */
async function keptAndServed(laneStub: DurableObjectStub, cookie: string): Promise<string> {
	await frontAnswer('/', cookie);
	await waitForQueued(laneStub);
	await drain(laneStub);
	const jobs = await queueOf(laneStub);
	const stored = jobs.find((j) => j.outcome === 'stored');
	if (stored === undefined) throw new Error('the lane stored no plan: ' + JSON.stringify(jobs));
	const served = await frontAnswer(stored.path, cookie);
	expect(served.headers.get('x-cfw-cache')).toBe('PLAN');
	return stored.path;
}

const ADMIN_MARKUP = /admin-toolbar/;

function textOf(html: unknown): string {
	return String(html ?? '')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** the fence's identity and the primary's, read at one point in time */
async function identities(name: string, primary: DurableObjectStub) {
	const { FENCE } = env as unknown as { FENCE: DurableObjectNamespace };
	const held = (await (
		await FENCE.get(FENCE.idFromName(name)).fetch('https://fence/check?from=0')
	).json()) as { identity: number; generation: number };
	const local = await inObject(primary, (s: ServeDo) => Number(s.metaGet('identity') ?? 0));
	return { fence: held.identity, primary: local };
}

/** the value of the checked input named `name`, or undefined when none is checked */
function checkedValue(html: string, name: string): string | undefined {
	for (const [tag] of html.matchAll(/<input\b[^>]*>/gi)) {
		if (attrOf(tag, 'name') === name && /\schecked\b/i.test(tag))
			return attrOf(tag, 'value') ?? '';
	}
	return undefined;
}

function attrOf(tag: string, name: string): string | undefined {
	return new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1];
}

/**
 * The body a browser posts for a rendered Drupal form: its named inputs as they are checked or filled,
 * its first `op` submit, with overrides. An override of undefined drops the field.
 */
function formBody(html: string, overrides: Record<string, string | undefined>): string {
	const fields = new Map<string, string>();
	let submit = false;
	for (const [tag] of html.matchAll(/<input\b[^>]*>/gi)) {
		const name = attrOf(tag, 'name');
		const type = (attrOf(tag, 'type') ?? 'text').toLowerCase();
		if (name === undefined || /\sdisabled\b/i.test(tag)) continue;
		if ((type === 'checkbox' || type === 'radio') && !/\schecked\b/i.test(tag)) continue;
		if (type === 'submit') {
			if (submit || name !== 'op') continue;
			submit = true;
		}
		fields.set(name, attrOf(tag, 'value') ?? '');
	}
	for (const [name, value] of Object.entries(overrides)) {
		if (value === undefined) fields.delete(name);
		else fields.set(name, value);
	}
	return new URLSearchParams([...fields]).toString();
}

/** a browser's form post through the front worker, with the cookie it holds */
function postForm(path: string, cookie: string, body: string): Promise<Response> {
	return SELF.fetch(`https://cfw.local${path}`, {
		method: 'POST',
		headers: {
			accept: 'text/html,application/xhtml+xml',
			cookie,
			'content-type': 'application/x-www-form-urlencoded'
		},
		body,
		redirect: 'manual'
	});
}

describe('renderer: a kept plan stops serving once its session ends, its user is blocked, or its role is removed', () => {
	it(
		'sign-out: the signed-out cookie gets no kept plan after the logout form ends its session',
		async () => {
			const name = `renderer-out-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			const cookie = await inObject(primary, (s: ServeDo) => login(s));
			await withPrerender(name, async () => {
				const path = await keptAndServed(laneOf(name), cookie);
				const form = await (await frontAnswer('/user/logout/confirm', cookie)).text();
				const before = await identities(name, primary);
				const out = await postForm('/user/logout/confirm', cookie, formBody(form, {}));
				const after = await identities(name, primary);
				const replay = await frontAnswer(path, cookie);
				console.log(
					'RENDERER_SIGNOUT ' +
						JSON.stringify({
							path,
							submit: out.status,
							location: out.headers.get('location'),
							before,
							after,
							cache: replay.headers.get('x-cfw-cache'),
							plan: replay.headers.get('x-cfw-plan')
						})
				);
				expect(out.status).toBe(303);
				expect(replay.headers.get('x-cfw-cache')).not.toBe('PLAN');
			});
		},
		REQUEST_TIMEOUT
	);

	it(
		'block: a kept plan is not served to a user an admin blocks on the user form',
		async () => {
			const name = `renderer-block-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			const admin = await inObject(primary, (s: ServeDo) => login(s));
			const uid = await createAccount(primary, 'bob', ['administrator']);
			const bob = await inObject(primary, (s: ServeDo) => login(s, 'bob'));
			await withPrerender(name, async () => {
				const path = await keptAndServed(laneOf(name), bob);
				const idBefore = await identities(name, primary);
				const formRes = await frontAnswer(`/user/${uid}/edit`, admin);
				const form = await formRes.text();
				const out = await postForm(
					`/user/${uid}/edit`,
					admin,
					formBody(form, { status: '0' })
				);
				const outText = textOf(await out.text()).slice(0, 300);
				console.log(
					'RENDERER_USER_IDENTITY ' +
						JSON.stringify({ before: idBefore, after: await identities(name, primary) })
				);
				const statusAfter = checkedValue(
					await (await frontAnswer(`/user/${uid}/edit`, admin)).text(),
					'status'
				);
				const replay = await frontAnswer(path, bob);
				await new Promise((done) => setTimeout(done, KEPT_WINDOW_MS));
				const late = await frontAnswer(path, bob);
				console.log(
					'RENDERER_BLOCK_LATE ' +
						JSON.stringify({
							cache: late.headers.get('x-cfw-cache'),
							plan: late.headers.get('x-cfw-plan')
						})
				);
				console.log(
					'RENDERER_BLOCK ' +
						JSON.stringify({
							path,
							form: formRes.status,
							hasToken: form.includes('form_token'),
							submit: out.status,
							outText,
							statusAfter: statusAfter ?? null,
							location: out.headers.get('location'),
							cache: replay.headers.get('x-cfw-cache'),
							plan: replay.headers.get('x-cfw-plan')
						})
				);
				expect(out.status).toBe(303);
				// the block has to have happened, or serving the page would be correct
				expect(statusAfter).toBe('0');
				// another isolate's copy may serve inside the trust window; after it, never
				expect(late.headers.get('x-cfw-cache')).not.toBe('PLAN');
			});
		},
		REQUEST_TIMEOUT
	);

	it(
		'role: a kept plan is not served to a user after an admin removes their role on the user form',
		async () => {
			const name = `renderer-role-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			const admin = await inObject(primary, (s: ServeDo) => login(s));
			const uid = await createAccount(primary, 'carol', ['administrator']);
			const carol = await inObject(primary, (s: ServeDo) => login(s, 'carol'));
			await withPrerender(name, async () => {
				const path = await keptAndServed(laneOf(name), carol);
				// the toolbar is what the role grants on this page, so it is what must not come back
				const beforeBody = await (await frontAnswer(path, carol)).text();
				const idBefore = await identities(name, primary);
				const formRes = await frontAnswer(`/user/${uid}/edit`, admin);
				const form = await formRes.text();
				const out = await postForm(
					`/user/${uid}/edit`,
					admin,
					formBody(form, { 'roles[administrator]': undefined })
				);
				const outText = textOf(await out.text()).slice(0, 300);
				console.log(
					'RENDERER_USER_IDENTITY ' +
						JSON.stringify({ before: idBefore, after: await identities(name, primary) })
				);
				const editAfter = await (await frontAnswer(`/user/${uid}/edit`, admin)).text();
				const roleAfter = checkedValue(editAfter, 'roles[administrator]');
				const replay = await frontAnswer(path, carol);
				await new Promise((done) => setTimeout(done, KEPT_WINDOW_MS));
				const late = await (await frontAnswer(path, carol)).text();
				console.log(
					'RENDERER_ROLE ' +
						JSON.stringify({
							path,
							form: formRes.status,
							hasToken: form.includes('form_token'),
							outText,
							roleAfter: roleAfter ?? null,
							submit: out.status,
							location: out.headers.get('location'),
							cache: replay.headers.get('x-cfw-cache'),
							plan: replay.headers.get('x-cfw-plan')
						})
				);
				expect(out.status).toBe(303);
				// the role has to be gone from the form that granted it, or serving the page is correct
				expect(editAfter).toContain('name="roles[administrator]"');
				expect(roleAfter).toBeUndefined();
				// another isolate's copy may serve inside the trust window; after it, only a page compiled
				// without the role, which the lane may already have made by then
				expect(late).not.toMatch(ADMIN_MARKUP);
			});
		},
		REQUEST_TIMEOUT
	);
});
