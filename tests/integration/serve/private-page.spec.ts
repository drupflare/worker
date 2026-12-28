import { describe, expect, it } from 'vitest';
import {
	PRIVATE_PAGE_TTL_MS,
	PRIVATE_STALE_MAX_MS,
	laneRefreshes,
	renderAhead,
	sessionState
} from '../../../src/do/private-page';
import { createUser, drupalOp, renderPage } from '../../../src/drupal/php/site';
import { replicaName } from '../../../src/ops/replica/routing';
import type { SitePhpDurableObject } from '../../../src/site-do';
import {
	freshSite,
	inObject,
	invalidateTag,
	namedSite,
	type ServeDo
} from '../../helpers/serve-do';

const PASS = 'cfw-Replay-Pass-7731';
const ORIGIN = 'https://do.local';
const PAGE = '/admin/content';
const STATUS = '/admin/reports/status';
const SUBMITTED = 'Submitted by the writer';

type Payload = Record<string, unknown>;

async function login(site: ServeDo, name: string): Promise<string> {
	const result = (await site.runJson(
		renderPage('/user/login', [], false, {
			method: 'POST',
			body: `name=${name}&pass=${encodeURIComponent(PASS)}&form_id=user_login_form&op=Log+in`,
			contentType: 'application/x-www-form-urlencoded',
			cookie: '',
			origin: ORIGIN
		})
	)) as Payload;
	const lines = (result['setCookie'] ?? []) as string[];
	return lines.find((line) => /^S?SESS/.test(line))?.split(';')[0] ?? '';
}

async function view(
	site: ServeDo,
	cookie: string,
	path = PAGE,
	extra: Record<string, string> = {}
) {
	const res = await site.fetch(
		new Request(`${ORIGIN}/__serve?path=${encodeURIComponent(path)}`, {
			headers: { cookie, accept: 'text/html,application/xhtml+xml', ...extra }
		})
	);
	return { tier: res.headers.get('x-cfw-cache'), body: await res.text(), status: res.status };
}

/** a background render is started by the view that answers stale; wait for its row to land */
async function settled(check: () => boolean | Promise<boolean>, tries = 60): Promise<boolean> {
	for (let i = 0; i < tries; i++) {
		if (await check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return check();
}

/** the text and hidden inputs of a form with their values, as a browser would send them back */
function inputFields(html: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const tag of html.match(/<input[^>]*>/g) ?? []) {
		if (/type="(submit|button|checkbox|radio|file)"/.test(tag)) continue;
		const name = /name="([^"]+)"/.exec(tag)?.[1];
		const value = /value="([^"]*)"/.exec(tag)?.[1] ?? '';
		if (name) out[name] = value;
	}
	return out;
}

const SITE_FORM = '/admin/config/system/site-information';

/** Drupal's own error text, so a form that re-renders says why */
function errorsOf(html: string): string {
	const region = /class="[^"]*messages[^"]*"[\s\S]{0,1200}?<\/div>/g;
	return (html.match(region) ?? [])
		.map((block) =>
			block
				.replace(/<[^>]*>/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
		)
		.join(' | ')
		.slice(0, 400);
}

const encodeForm = (fields: Record<string, string>) =>
	Object.entries(fields)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join('&');

// an unchecked checkbox sends nothing, so the status field is sent as a browser would send it checked
const post = (body: string, cookie: string) => ({
	method: 'POST',
	body,
	contentType: 'application/x-www-form-urlencoded',
	cookie,
	origin: ORIGIN
});

function renderedAt(site: ServeDo, path: string): number {
	const row = site.sql
		.exec('SELECT rendered_at FROM cfw_private_page WHERE path = ?', path)
		.toArray()[0] as { rendered_at: number } | undefined;
	return Number(row?.rendered_at ?? 0);
}

describe('a signed-in page replayed to the session it was rendered for', () => {
	it('answers stale at once, renders the change for its writer, and replays fresh after', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			await site.fetch(new Request(`${ORIGIN}/__migrate?all=1`));
			await site.fetch(
				new Request(`${ORIGIN}/__firstrun`, {
					method: 'POST',
					body: JSON.stringify({ adminPass: PASS, siteName: 'Replay' }),
					headers: { 'content-type': 'application/json' }
				})
			);
			await site.runJson(renderPage('/', [], false, { cookie: '' }));
			await site.runJson(createUser({ name: 'alice', pass: PASS }));
			const admin = await login(site, 'admin');
			const other = await login(site, 'admin');

			const first = await view(site, admin);
			const replayed = await view(site, admin);
			const hard = await view(site, admin, PAGE, { 'cache-control': 'no-cache' });
			await view(site, other);

			// the writer's own form: its page renders at once, while the other session's copy waits
			const formPage = (await site.runJson(
				renderPage(SITE_FORM, [], false, { cookie: admin, origin: ORIGIN })
			)) as Payload;
			const addFields = inputFields(String(formPage['html'] ?? ''));
			const submitted = (await site.runJson(
				renderPage(
					SITE_FORM,
					[],
					false,
					post(
						encodeForm({
							...addFields,
							site_name: SUBMITTED,
							op: 'Save configuration'
						}),
						admin
					)
				)
			)) as Payload;
			// the first view consumes the save message, which changes the session, so it is not kept
			const writer = await view(site, admin);
			await view(site, admin);
			const writerReplayed = await view(site, admin);
			const staleForOther = await view(site, other);
			let freshForOther = staleForOther;
			await settled(async () => {
				freshForOther = await view(site, other);
				return freshForOther.body.includes(SUBMITTED);
			});

			// a redirect rendered ahead is served to the request that follows it
			renderAhead(
				site as never,
				new Request(`${ORIGIN}/__serve?path=%2Fnode%2Fadd`, {
					method: 'POST',
					headers: { cookie: admin }
				}),
				PAGE
			);
			const followed = await view(site, admin);

			// a save that ran on a lane never reaches this object's drop; the write cookie has to
			await view(site, admin);
			const kept = await view(site, admin);
			const afterLaneWrite = await view(site, `${admin}; cfw_wgen=999999999`);

			site.sql.exec('DELETE FROM sessions');
			const loggedOut = await view(site, admin);
			return {
				first,
				replayed,
				hard,
				submitted: Number(submitted['status']),
				formStatus: Number(formPage['status']),
				formFields: Object.keys(addFields).join(','),
				submittedErrors: errorsOf(String(submitted['html'] ?? '')),
				writer,
				writerReplayed,
				staleForOther,
				freshForOther,
				followed,
				kept,
				afterLaneWrite,
				loggedOut
			};
		});

		expect(seen.first.status).toBe(200);
		expect(seen.replayed.tier).toBe('PRIVATE');
		expect(seen.replayed.body).toBe(seen.first.body);
		expect(seen.hard.tier).not.toBe('PRIVATE');
		expect(seen.formStatus).toBe(200);
		expect(seen.formFields).toContain('form_build_id');
		expect(seen.submittedErrors).toBe('');
		expect(seen.submitted).toBe(303);
		expect(seen.writer.tier).not.toBe('PRIVATE');
		expect(seen.writer.body).toContain(SUBMITTED);
		expect(seen.writerReplayed.tier).toBe('PRIVATE');
		expect(seen.writerReplayed.body).toContain(SUBMITTED);
		expect(seen.staleForOther.tier).toBe('PRIVATE');
		expect(seen.staleForOther.body).not.toContain(SUBMITTED);
		expect(seen.freshForOther.tier).toBe('PRIVATE');
		expect(seen.freshForOther.body).toContain(SUBMITTED);
		expect(seen.followed.tier).toBe('PRIVATE');
		expect(seen.kept.tier).toBe('PRIVATE');
		expect(seen.afterLaneWrite.tier).not.toBe('PRIVATE');
		expect(seen.loggedOut.tier).not.toBe('PRIVATE');
	}, 900_000);

	it('renders a role permission change, replays the status report, and renders past the stale cap', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
			await site.fetch(
				new Request(`${ORIGIN}/__firstrun`, {
					method: 'POST',
					body: JSON.stringify({ adminPass: PASS, siteName: 'Replay' }),
					headers: { 'content-type': 'application/json' }
				})
			);
			await site.runJson(createUser({ name: 'bob', pass: PASS }));
			const admin = await login(site, 'admin');
			const bob = await login(site, 'bob');

			const bobDenied = await view(site, bob);
			await site.runJson(
				drupalOp(
					`\\Drupal\\user\\Entity\\Role::load('authenticated')->grantPermission('access content overview')->save();`
				)
			);
			const bobAllowed = await view(site, bob);
			const bobReplayed = await view(site, bob);
			await site.runJson(
				drupalOp(
					`\\Drupal\\user\\Entity\\Role::load('authenticated')->revokePermission('access content overview')->save();`
				)
			);
			const bobRevoked = await view(site, bob);

			await view(site, admin, STATUS);
			const statusReplayed = await view(site, admin, STATUS);

			site.sql.exec(
				'UPDATE cfw_private_page SET rendered_at = rendered_at - ?',
				PRIVATE_STALE_MAX_MS + 1000
			);
			const pastCap = await view(site, admin, STATUS);

			await view(site, admin, PAGE);
			site.sql.exec(
				'UPDATE cfw_private_page SET rendered_at = rendered_at - ? WHERE path = ?',
				PRIVATE_PAGE_TTL_MS + 1000,
				PAGE
			);
			const aged = renderedAt(site, PAGE);
			const pastTtl = await view(site, admin, PAGE);
			const refreshed = await settled(() => renderedAt(site, PAGE) > aged);

			// a refresh that is refused must not leave the old copy to be answered again
			await site.runJson(
				drupalOp(
					`\\Drupal\\node\\Entity\\Node::create(['type' => 'page', 'title' => 'Gone soon', 'status' => 1, 'uid' => 1])->save();`
				)
			);
			const [made] = site.sql
				.exec('SELECT MAX(nid) AS nid FROM node_field_data')
				.toArray() as { nid: number }[];
			const node = `/node/${made!.nid}`;
			await view(site, bob, node);
			const nodeKept = await view(site, bob, node);
			await site.runJson(
				drupalOp(
					`\\Drupal\\node\\Entity\\Node::load(${made!.nid})->setUnpublished()->save();`
				)
			);
			const nodeStale = await view(site, bob, node);
			const evicted = await settled(() => renderedAt(site, node) === 0);
			const nodeAfter = await view(site, bob, node);
			return {
				nodeKept,
				nodeStale,
				evicted,
				nodeAfter,
				bobDenied,
				bobAllowed,
				bobReplayed,
				bobRevoked,
				statusReplayed,
				pastCap,
				pastTtl,
				refreshed
			};
		});

		expect(seen.bobDenied.status).toBe(403);
		expect(seen.bobAllowed.status).toBe(200);
		expect(seen.bobReplayed.tier).toBe('PRIVATE');
		expect(seen.bobRevoked.tier).not.toBe('PRIVATE');
		expect(seen.bobRevoked.status).toBe(403);
		expect(seen.statusReplayed.tier).toBe('PRIVATE');
		expect(seen.pastCap.tier).not.toBe('PRIVATE');
		expect(seen.pastTtl.tier).toBe('PRIVATE');
		expect(seen.refreshed).toBe(true);
		expect(seen.nodeKept.tier).toBe('PRIVATE');
		expect(seen.nodeStale.tier).toBe('PRIVATE');
		expect(seen.evicted).toBe(true);
		expect(seen.nodeAfter.tier).not.toBe('PRIVATE');
		expect(seen.nodeAfter.status).toBe(403);
	}, 900_000);
});

type CatchUp = {
	ran: boolean;
	records: number;
	applied: number;
	advertised: number;
	stage: string;
};

const STALE_BY_MS = 400_000;
const LANE_TIMEOUT = 900_000;

async function onPrimary<T>(primary: string, fn: (site: ServeDo) => Promise<T> | T): Promise<T> {
	return (await inObject(namedSite(primary), async (site: ServeDo) => {
		(site.env as Record<string, unknown>).REPLICA_READ_ONLY = '0';
		return fn(site);
	})) as T;
}

async function onLane<T>(lane: string, fn: (site: ServeDo) => Promise<T> | T): Promise<T> {
	return (await inObject(namedSite(lane), async (site: ServeDo) => fn(site))) as T;
}

/** the helper's `ServeDo` omits the lane fields; the object is the real `SitePhpDurableObject` */
function asSite(site: ServeDo): SitePhpDurableObject {
	return site as unknown as SitePhpDurableObject;
}

function renderedOnLane(site: ServeDo): boolean {
	return asSite(site).lastAuthenticatedAt !== undefined;
}

/** a primary installed and filled, with lane 1 copied from it (not yet caught up) */
async function poolOf(
	name: string,
	lanes = 1
): Promise<{ primary: string; lane: string; lanes: string[] }> {
	const primary = `private.lane.${name}`;
	await onPrimary(primary, async (site) => {
		await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
		await site.fetch(
			new Request(`${ORIGIN}/__firstrun`, {
				method: 'POST',
				body: JSON.stringify({ adminPass: PASS, siteName: name }),
				headers: { 'content-type': 'application/json' }
			})
		);
	});
	for (let lane = 1; lane <= lanes; lane++) {
		let cursor = '';
		for (let step = 0; step < 40; step++) {
			const out = await onPrimary(primary, async (site) => {
				const res = await site.fetch(
					new Request(
						`${ORIGIN}/__replica?action=provision&lane=${lane}&budget=4000` +
							(cursor === '' ? '' : `&cursor=${encodeURIComponent(cursor)}`)
					)
				);
				return (await res.json()) as { ok: boolean; done: boolean; cursor?: unknown };
			});
			expect(out.ok).toBe(true);
			if (out.done) break;
			cursor = JSON.stringify(out.cursor);
			if (step === 39) throw new Error('the lane copy did not finish in 40 steps');
		}
	}
	const names = Array.from({ length: lanes }, (_, i) => replicaName(primary, i + 1));
	return { primary, lane: names[0]!, lanes: names };
}

/** pulls the log until the lane is `SERVING` and holds everything the primary has sealed */
async function catchUpLane(lane: string): Promise<void> {
	for (let round = 0; round < 20; round++) {
		const out = await onLane(lane, async (site) => {
			const res = await site.fetch(new Request(`${ORIGIN}/__replica?action=catchup`));
			return (await res.json()) as CatchUp;
		});
		if (out.stage === 'SERVING' && out.records === 0 && out.applied === out.advertised) return;
	}
	throw new Error('the lane did not catch up');
}

/** every kept row for a path, with the session it belongs to */
function rowsFor(site: ServeDo, path: string): { sid: string; renderedAt: number }[] {
	return (
		site.sql
			.exec('SELECT sid, rendered_at FROM cfw_private_page WHERE path = ? ORDER BY sid', path)
			.toArray() as { sid: string; rendered_at: number }[]
	).map((r) => ({ sid: String(r.sid), renderedAt: Number(r.rendered_at) }));
}

/** ages every kept row for `path` so it answers stale and starts a refresh */
function ageRows(site: ServeDo, path: string): void {
	site.sql.exec(
		'UPDATE cfw_private_page SET rendered_at = rendered_at - ? WHERE path = ?',
		STALE_BY_MS,
		path
	);
}

/** the kept row's render time for a path, read on the primary */
async function keptAt(primary: string, path: string): Promise<number> {
	return onPrimary(primary, (site) => rowsFor(site, path)[0]?.renderedAt ?? 0);
}

describe('a stale signed-in page is re-rendered on a provisioned lane', () => {
	it(
		'renders on the lane and keeps the page on the primary',
		async () => {
			const { primary, lane } = await poolOf('render');
			const cookie = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookie));
			await catchUpLane(lane);
			const gens = {
				lane: await onLane(lane, (site) => site.commitSeq()),
				required: await onPrimary(primary, (site) => asSite(site).copyableGeneration())
			};
			const kept = await keptAt(primary, PAGE);
			await onPrimary(primary, (site) => ageRows(site, PAGE));

			const stale = await onPrimary(primary, (site) => view(site, cookie));
			const refreshed = await settled(async () => (await keptAt(primary, PAGE)) > kept);
			const laneRendered = await settled(() => onLane(lane, (site) => renderedOnLane(site)));

			expect(gens.lane >= gens.required, JSON.stringify(gens)).toBe(true);
			expect(stale.tier).toBe('PRIVATE');
			expect(refreshed).toBe(true);
			expect(laneRendered).toBe(true);
		},
		LANE_TIMEOUT
	);

	it(
		'dispatches two stale renders to two lanes at once',
		async () => {
			const { primary, lanes } = await poolOf('parallel', 2);
			const cookieA = await onPrimary(primary, (site) => login(site, 'admin'));
			const cookieB = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookieA));
			await onPrimary(primary, (site) => view(site, cookieB));
			for (const lane of lanes) await catchUpLane(lane);
			await onPrimary(primary, (site) => ageRows(site, PAGE));

			await onPrimary(primary, (site) =>
				Promise.all([view(site, cookieA), view(site, cookieB)])
			);
			const rendered = await settled(async () => {
				const flags = await Promise.all(
					lanes.map((lane) => onLane(lane, (site) => renderedOnLane(site)))
				);
				return flags.every(Boolean);
			});
			const seen = await onPrimary(primary, (site) => laneRefreshes(asSite(site)));

			expect(rendered).toBe(true);
			expect(seen.lanes).toEqual([1, 2]);
			// the peak counts jobs holding a lane at once on this primary; 2 means both lanes were busy together
			expect(seen.peak).toBe(2);
		},
		LANE_TIMEOUT
	);

	it(
		'falls back to the primary when the lane is not SERVING',
		async () => {
			const { primary, lane } = await poolOf('idle');
			const cookie = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookie));
			const kept = await keptAt(primary, PAGE);
			// a new lane's own alarm can catch it up at any point, so take it out of service here
			const stage = await onLane(lane, (site) => site.setReplicaStage('WITHDRAWN').stage);
			await onPrimary(primary, (site) => ageRows(site, PAGE));

			const stale = await onPrimary(primary, (site) => view(site, cookie));
			const refreshed = await settled(async () => (await keptAt(primary, PAGE)) > kept);
			const laneRendered = await onLane(lane, (site) => renderedOnLane(site));

			expect(stage).not.toBe('SERVING');
			expect(stale.tier).toBe('PRIVATE');
			expect(refreshed).toBe(true);
			expect(laneRendered).toBe(false);
		},
		LANE_TIMEOUT
	);

	it(
		'falls back and asks the lane to catch up when a write has passed it',
		async () => {
			const { primary, lane } = await poolOf('behind');
			const cookie = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookie));
			await catchUpLane(lane);
			const kept = await keptAt(primary, PAGE);
			await onPrimary(primary, (site) =>
				site.runJson(createUser({ name: 'carol', pass: PASS }))
			);
			await onPrimary(primary, (site) => ageRows(site, PAGE));

			const stale = await onPrimary(primary, (site) => view(site, cookie));
			const refreshed = await settled(async () => (await keptAt(primary, PAGE)) > kept);
			const laneRendered = await onLane(lane, (site) => renderedOnLane(site));
			const caughtUp = await settled(async () => {
				const target = await onPrimary(primary, (site) =>
					asSite(site).copyableGeneration()
				);
				return (await onLane(lane, (site) => site.commitSeq())) >= target;
			});

			expect(stale.tier).toBe('PRIVATE');
			expect(refreshed).toBe(true);
			expect(laneRendered).toBe(false);
			expect(caughtUp).toBe(true);
		},
		LANE_TIMEOUT
	);

	it(
		'renders a hard-tag change on the primary, whatever the lane holds',
		async () => {
			const { primary, lane } = await poolOf('hard');
			const cookie = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookie));
			await catchUpLane(lane);
			await onPrimary(primary, (site) => invalidateTag(site, 'user:1'));

			const after = await onPrimary(primary, (site) => view(site, cookie));
			const laneRendered = await onLane(lane, (site) => renderedOnLane(site));

			expect(after.tier).not.toBe('PRIVATE');
			expect(after.status).toBe(200);
			expect(laneRendered).toBe(false);
		},
		LANE_TIMEOUT
	);

	it(
		'stores a lane render only under the session whose cookie was sent',
		async () => {
			const { primary, lane } = await poolOf('sessions');
			const cookieA = await onPrimary(primary, (site) => login(site, 'admin'));
			const cookieB = await onPrimary(primary, (site) => login(site, 'admin'));
			await onPrimary(primary, (site) => view(site, cookieA));
			await onPrimary(primary, (site) => view(site, cookieB));
			await catchUpLane(lane);
			await onPrimary(primary, (site) => ageRows(site, PAGE));
			const sidA = await onPrimary(
				primary,
				async (site) => (await sessionState(asSite(site), cookieA))?.sid
			);
			const sidB = await onPrimary(
				primary,
				async (site) => (await sessionState(asSite(site), cookieB))?.sid
			);
			const before = await onPrimary(primary, (site) => rowsFor(site, PAGE));
			const staleA = before.find((r) => r.sid === sidA)?.renderedAt ?? 0;
			const staleB = before.find((r) => r.sid === sidB)?.renderedAt ?? 0;

			await onPrimary(primary, (site) => view(site, cookieA));
			const refreshedA = await settled(async () => {
				const rows = await onPrimary(primary, (site) => rowsFor(site, PAGE));
				return (rows.find((r) => r.sid === sidA)?.renderedAt ?? 0) > staleA;
			});
			const after = await onPrimary(primary, (site) => rowsFor(site, PAGE));

			expect(refreshedA).toBe(true);
			expect(after.find((r) => r.sid === sidB)?.renderedAt).toBe(staleB);
		},
		LANE_TIMEOUT
	);
});
