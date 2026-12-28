import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { settleFence } from '../../../src/do/fence';
import { joomlaSession } from '../../../src/do/prerender/joomla';
import { joomlaRender } from '../../../src/joomla/site-php';
import { replicaName } from '../../../src/ops/replica/routing';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { KEPT_TRUST_MS } from '../../../src/site/kept-plan';
import { asBrowser, inObject, namedSite, type ServeDo } from '../../helpers/serve-do';

/**
 * The Joomla prerender lane on a booted site, through the front worker: a signed-in view is queued,
 * the queue drains, and the next view is served from a kept plan. Needs `assets/joomla`; a clean
 * checkout has none and the spec fails at the first boot.
 */

const REQUEST_TIMEOUT = 900_000;
const ORIGIN = 'https://joomla.example';
const PASSWORD = 'Owner-Passw0rd-1';
const MAX_DRAINS = 400;
const PREFIX = 'jos_';
/** ordinary signed-in views: an uncached path each, so the object renders them */
const VIEWS = [
	'/index.php?option=com_content&view=featured',
	'/index.php?option=com_content&view=article&id=1&catid=2'
];

type Payload = Record<string, unknown>;
type QueueRow = { path: string; depth: number; state: string; outcome: string | null };
type Host = {
	runJsonMaybeParked(code: string): Promise<Payload>;
	resetPhp(): void;
};
type Snapshot = Map<string, Map<number, string>>;

async function install(site: ServeDo): Promise<void> {
	Object.assign(site.env, {
		CMS: 'joomla',
		SQL_CHUNK_PREFIX: 'joomla/sql',
		SITE_ORIGIN: ORIGIN,
		HEAP_SNAPSHOT: '0',
		REPLICA_READ_ONLY: '0',
		// the object reports the roles the front keys a plan on only when it has this flag
		PRERENDER: '1'
	});
	await (site as unknown as { migrator(): { runAll(): Promise<unknown> } }).migrator().runAll();
	await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ adminPass: PASSWORD, adminName: 'owner' })
		})
	);
}

/** one Joomla render on a fresh interpreter, dropped after, as the fill path does */
async function render(
	site: ServeDo,
	path: string,
	request: Parameters<typeof joomlaRender>[1] = {}
): Promise<Payload> {
	const host = site as unknown as Host;
	const reply = await host.runJsonMaybeParked(joomlaRender(path, { origin: ORIGIN, ...request }));
	host.resetPhp();
	return reply;
}

const cookieOf = (setCookie: unknown, fallback: string): string =>
	String(((setCookie as string[] | undefined) ?? [])[0] ?? fallback).split(';')[0] ?? '';

const tokenOf = (html: unknown): string | undefined =>
	/<input type="hidden" name="([0-9a-f]{32})" value="1">/.exec(String(html ?? ''))?.[1];

/** the administrator form sign-in; returns the signed-in Cookie header */
async function signIn(site: ServeDo): Promise<string> {
	const form = await render(site, '/administrator/');
	const session = cookieOf(form['setCookie'], '');
	const body = new URLSearchParams({
		username: 'owner',
		passwd: PASSWORD,
		option: 'com_login',
		task: 'login',
		return: btoa('index.php'),
		[tokenOf(form['html']) ?? 'missing']: '1'
	}).toString();
	const login = await render(site, '/administrator/index.php', {
		method: 'POST',
		contentType: 'application/x-www-form-urlencoded',
		body,
		cookie: session
	});
	return cookieOf(login['setCookie'], session);
}

/** the site (front-end) sign-in: a session of its own, which the front worker's Cookie header carries */
async function siteSignIn(site: ServeDo): Promise<string> {
	// the non-SEF login URL answers 301 to this one, which is where the form and its token are
	const page = await render(site, '/index.php/component/users/login');
	const session = cookieOf(page['setCookie'], '');
	const body = new URLSearchParams({
		username: 'owner',
		password: PASSWORD,
		option: 'com_users',
		task: 'user.login',
		return: btoa('index.php'),
		[tokenOf(page['html']) ?? 'missing']: '1'
	}).toString();
	const login = await render(site, '/index.php?option=com_users&task=user.login', {
		method: 'POST',
		contentType: 'application/x-www-form-urlencoded',
		body,
		cookie: session
	});
	console.log(
		'JOOMLA_SITE_LOGIN ' +
			JSON.stringify({
				pageStatus: page['status'],
				pageLocation: page['location'] ?? null,
				hasToken: tokenOf(page['html']) !== undefined,
				loginStatus: login['status'],
				loginLocation: login['location'] ?? null,
				loginSetCookie: login['setCookie'] ?? null,
				loginHead: String(login['html'] ?? '').slice(0, 300)
			})
	);
	return cookieOf(login['setCookie'], session);
}

/** every table of the site's own prefix, row by row, keyed by rowid */
function snapshot(site: ServeDo): Snapshot {
	const names = (
		site.ctx.storage.sql
			.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
			.toArray() as { name: string }[]
	)
		.map((r) => r.name)
		.filter((n) => n.startsWith(PREFIX));
	const out: Snapshot = new Map();
	for (const name of names) {
		const rows = new Map<number, string>();
		for (const row of site.ctx.storage.sql
			.exec(`SELECT rowid AS __rid, * FROM "${name}"`)
			.toArray() as Record<string, unknown>[]) {
			rows.set(Number(row['__rid']), JSON.stringify(row));
		}
		out.set(name, rows);
	}
	return out;
}

/** the tables whose rows changed between two snapshots, with the columns that moved */
function changed(before: Snapshot, after: Snapshot): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const [table, rows] of after) {
		const old = before.get(table) ?? new Map<number, string>();
		const columns = new Set<string>();
		for (const [rid, json] of rows) {
			const prior = old.get(rid);
			if (prior === json) continue;
			const now = JSON.parse(json) as Record<string, unknown>;
			const was = prior === undefined ? {} : (JSON.parse(prior) as Record<string, unknown>);
			for (const key of new Set([...Object.keys(now), ...Object.keys(was)])) {
				if (JSON.stringify(now[key]) !== JSON.stringify(was[key])) columns.add(key);
			}
			if (prior === undefined) columns.add('(inserted)');
		}
		for (const rid of old.keys()) if (!rows.has(rid)) columns.add('(deleted)');
		if (columns.size > 0) out[table] = [...columns].sort();
	}
	return out;
}

async function queueOf(laneStub: DurableObjectStub): Promise<QueueRow[]> {
	const view = (await (await laneStub.fetch('https://do.local/__prerender-queue')).json()) as {
		jobs: QueueRow[];
	};
	return view.jobs;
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

/** the visitor's own route, through the front worker */
const frontAnswer = (path: string, cookie: string): Promise<Response> =>
	SELF.fetch(`https://cfw.local${path}`, asBrowser(cookie));

describe('joomla lane: a signed-in view is queued, the next is served from a kept plan, and the plan ends with the change', () => {
	it(
		'a plan is served until a save or a sign-out ends it, and another session is never served it',
		async () => {
			const name = `joomla-gap-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			const lanes = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace })
				.PRERENDER_LANES;
			const laneStub = lanes.get(lanes.idFromName(replicaName(name, 1)));
			const flags = env as unknown as Record<string, string | undefined>;

			await inObject(primary, install);
			const adminCookie = await inObject(primary, signIn);
			const cookie = await inObject(primary, siteSignIn);
			const otherCookie = await inObject(primary, siteSignIn);

			flags['CMS'] = 'joomla';
			flags['PRERENDER'] = '1';
			flags['SITE_ID'] = name;
			try {
				// the reader on the primary's own copy: the signed-in cookie, a guest, and an unknown session
				const reader = await inObject(primary, async (s: ServeDo) => {
					const site = s as unknown as SitePhpDurableObject;
					const owner = s.ctx.storage.sql
						.exec(`SELECT id FROM ${PREFIX}users WHERE username = 'owner'`)
						.toArray()[0] as { id: number } | undefined;
					return {
						owner: owner === undefined ? undefined : String(owner.id),
						signedIn: await joomlaSession(site, cookie, Date.now()),
						guest: await joomlaSession(site, 'x=1', Date.now())
					};
				});
				console.log('JOOMLA_READER ' + JSON.stringify(reader));
				const first = await frontAnswer('/', cookie);
				const queued = await waitForQueued(laneStub);
				const alarms = await drain(laneStub);
				const jobs = await queueOf(laneStub);
				const served = await frontAnswer('/', cookie);
				const otherServed = await frontAnswer('/', otherCookie);
				console.log(
					'JOOMLA_QUEUE ' +
						JSON.stringify({
							first: first.headers.get('x-cfw-cache'),
							firstPlan: first.headers.get('x-cfw-plan'),
							firstHeaders: [...first.headers].filter(([k]) => k.startsWith('x-cfw')),
							firstSetCookie: first.headers.getSetCookie(),
							queued: queued.map((j) => j.path),
							alarms,
							jobs
						})
				);
				console.log(
					'JOOMLA_SERVED ' +
						JSON.stringify({
							cache: served.headers.get('x-cfw-cache'),
							plan: served.headers.get('x-cfw-plan'),
							otherCache: otherServed.headers.get('x-cfw-cache'),
							otherPlan: otherServed.headers.get('x-cfw-plan')
						})
				);

				// two ordinary signed-in views: the generation must not move, and the table diff says what they wrote
				const genA = await inObject(primary, (s: ServeDo) => s.generation());
				const beforeViews = await inObject(primary, snapshot);
				const viewStatus: number[] = [];
				for (const path of VIEWS) {
					const reply = await inObject(primary, (s: ServeDo) =>
						render(s, path, { cookie })
					);
					viewStatus.push(Number(reply['status'] ?? 0));
				}
				const viewWrites = await inObject(primary, (s: ServeDo) =>
					changed(beforeViews, snapshot(s))
				);
				const genB = await inObject(primary, (s: ServeDo) => s.generation());
				console.log(
					'JOOMLA_VIEW_WRITES ' + JSON.stringify({ genA, genB, viewStatus, viewWrites })
				);

				// an article save ends the plan, and the save queues a fresh render for the session
				const save = await inObject(primary, async (s: ServeDo) => {
					// the administrator session: the article editor is behind the back end's cookie
					const cookie = adminCookie;
					const beforeSave = snapshot(s);
					const catid = s.ctx.storage.sql
						.exec(
							`SELECT id FROM ${PREFIX}categories WHERE extension = 'com_content' ORDER BY id LIMIT 1`
						)
						.toArray()[0] as { id: number } | undefined;
					const add = await render(
						s,
						'/administrator/index.php?option=com_content&task=article.add',
						{
							cookie
						}
					);
					const form = await render(
						s,
						'/administrator/index.php?option=com_content&view=article&layout=edit',
						{
							cookie: cookieOf(add['setCookie'], cookie)
						}
					);
					const body = new URLSearchParams({
						task: 'article.save',
						'jform[title]': 'Gap save check',
						'jform[alias]': 'gap-save-check',
						'jform[catid]': String(catid?.id ?? 2),
						'jform[articletext]': '<p>gap</p>',
						'jform[state]': '1',
						'jform[language]': '*',
						'jform[access]': '1',
						'jform[id]': '0',
						[tokenOf(form['html']) ?? 'missing']: '1'
					}).toString();
					const saved = await render(
						s,
						'/administrator/index.php?option=com_content&task=article.save',
						{
							method: 'POST',
							contentType: 'application/x-www-form-urlencoded',
							body,
							cookie
						}
					);
					// a request publishes to the keeper before it answers; a direct call has to do it
					await settleFence(s as unknown as SitePhpDurableObject);
					return {
						status: Number(saved['status'] ?? 0),
						generation: s.generation(),
						writes: changed(beforeSave, snapshot(s))
					};
				});
				// a change made elsewhere shows once the isolate's copy is older than the trust window
				await new Promise((done) => setTimeout(done, KEPT_TRUST_MS + 100));
				const afterSave = await frontAnswer('/', cookie);
				console.log(
					'JOOMLA_SAVE ' +
						JSON.stringify({ save, cache: afterSave.headers.get('x-cfw-cache') })
				);
				await waitForQueued(laneStub);
				await drain(laneStub);
				const replanned = await frontAnswer('/', cookie);

				// sign-out: the session row goes, so the plan must not answer the old cookie
				const logout = await inObject(primary, async (s: ServeDo) => {
					const page = await render(s, '/', { cookie });
					const out = await render(
						s,
						`/index.php?option=com_users&task=user.logout&${tokenOf(page['html']) ?? 'missing'}=1`,
						{ cookie }
					);
					await settleFence(s as unknown as SitePhpDurableObject, cookie);
					return out;
				});
				await new Promise((done) => setTimeout(done, KEPT_TRUST_MS + 100));
				const afterLogout = await frontAnswer('/', cookie);
				console.log(
					'JOOMLA_LOGOUT ' +
						JSON.stringify({
							status: logout['status'],
							replanned: replanned.headers.get('x-cfw-cache'),
							afterLogout: afterLogout.headers.get('x-cfw-cache')
						})
				);

				expect(reader.owner).toBeDefined();
				expect(reader.signedIn?.user).toBe(reader.owner);
				expect(reader.signedIn?.expires).toBeGreaterThan(Date.now());
				expect((reader.signedIn?.expires ?? 0) - Date.now()).toBeLessThanOrEqual(
					7.5 * 60_000
				);
				expect(reader.guest).toBeUndefined();
				expect(first.status).toBeLessThan(500);
				expect(jobs.filter((j) => j.state === 'queued')).toHaveLength(0);
				expect(jobs.some((j) => j.depth === 0 && j.outcome === 'stored')).toBe(true);
				expect(served.headers.get('x-cfw-cache')).toBe('PLAN');
				expect(otherServed.headers.get('x-cfw-cache')).not.toBe('PLAN');
				expect(genB).toBe(genA);
				expect(save.status).toBeLessThan(400);
				expect(save.generation).toBeGreaterThan(genB);
				// the lane may have rendered it again already; what may not happen is a plan older than the save
				if (afterSave.headers.get('x-cfw-cache') === 'PLAN') {
					expect(
						Number(afterSave.headers.get('x-cfw-generation'))
					).toBeGreaterThanOrEqual(save.generation);
				}
				expect(replanned.headers.get('x-cfw-cache')).toBe('PLAN');
				expect(afterLogout.headers.get('x-cfw-cache')).not.toBe('PLAN');
			} finally {
				delete flags['CMS'];
				delete flags['PRERENDER'];
				delete flags['SITE_ID'];
			}
		},
		REQUEST_TIMEOUT
	);
});
