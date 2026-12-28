import { describe, expect, it } from 'vitest';
import { emptyTally } from '../../../src/db/write/tally';
import { holdEffects } from '../../../src/do/prerender/held';
import { renderPage } from '../../../src/drupal/php/site';
import type { RefusedEffect } from '../../../src/ops/prerender/types';
import { authoritativeWrites, type AuthoritativeWrite } from '../../../src/ops/replica/policy';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;
const PASS = 'cfw-Held-Pass-4412';

/** a hold armed for the whole case, since these cases run renders without `heldRenderer` */
function holdActive(binary: Record<string, unknown>) {
	const held = holdEffects(binary);
	held.setActive(true);
	return held;
}
const ORIGIN = 'https://do.local';

type Payload = Record<string, unknown>;
type Req = Parameters<typeof renderPage>[3];

const get = (cookie: string): Req => ({
	method: 'GET',
	body: '',
	contentType: '',
	cookie,
	origin: ORIGIN
});

const post = (body: string, cookie: string): Req => ({
	method: 'POST',
	body,
	contentType: 'application/x-www-form-urlencoded',
	cookie,
	origin: ORIGIN
});

async function binaryOf(site: ServeDo): Promise<Record<string, unknown>> {
	const { binary } = await site.ensurePhp();
	return binary as unknown as Record<string, unknown>;
}

async function install(site: ServeDo): Promise<void> {
	await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
	await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			body: JSON.stringify({ adminPass: PASS, siteName: 'Held' }),
			headers: { 'content-type': 'application/json' }
		})
	);
}

/** a session cookie from a sign-in */
async function login(site: ServeDo): Promise<string> {
	const reply = (await site.runJson(
		renderPage(
			'/user/login',
			[],
			false,
			post(
				`name=admin&pass=${encodeURIComponent(PASS)}&form_id=user_login_form&op=Log+in`,
				''
			)
		)
	)) as Payload;
	const lines = Array.isArray(reply['setCookie']) ? (reply['setCookie'] as string[]) : [];
	return (lines.find((l) => /^S?SESS/.test(l)) ?? '').split(';')[0] ?? '';
}

function sessionCount(site: ServeDo): number {
	const rows = site.sql.exec('SELECT COUNT(*) AS n FROM sessions').toArray() as { n: number }[];
	return Number(rows[0]?.n ?? 0);
}

/** the cron key the site was installed with; the `/cron/{key}` route refuses any other */
function cronKey(site: ServeDo): string {
	const rows = site.sql
		.exec("SELECT value FROM key_value WHERE collection = 'state' AND name = 'system.cron_key'")
		.toArray() as { value: string }[];
	return /"([^"]+)"/.exec(String(rows[0]?.value ?? ''))?.[1] ?? '';
}

type Row = {
	status: number;
	html: number;
	location: unknown;
	refused: RefusedEffect[];
	/** the authoritative rows the render's writes committed, from the object's write tally */
	committed: AuthoritativeWrite[];
	/** every row the render wrote, replica-local fills included, from the same tally */
	rowsWritten: number;
	/** wall ms around the render; a synchronous PHP span may read low, see the results file */
	ms: number;
};

/** one render with the write tally armed and the hold's refusals drained for it */
async function render(
	site: ServeDo,
	path: string,
	req: Req,
	take: () => RefusedEffect[]
): Promise<Row> {
	site.writeTally = emptyTally();
	take();
	const t0 = Date.now();
	const reply = (await site.runJson(renderPage(path, [], false, req))) as Payload;
	const ms = Date.now() - t0;
	return {
		status: Number(reply['status'] ?? 0),
		html: String(reply['html'] ?? '').length,
		location: reply['location'] ?? null,
		refused: take(),
		committed: authoritativeWrites(site.writeTally ?? emptyTally()),
		rowsWritten: site.writeTally?.rowsWritten ?? 0,
		ms
	};
}

describe('held render on the real interpreter', () => {
	it(
		'warm pages render held with nothing committed or refused',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const held = holdActive(await binaryOf(site));
				const rows: Record<string, Row> = {};
				for (const path of ['/', '/', '/user/login']) {
					rows[path] = await render(site, path, get(''), held.take);
				}
				return rows;
			});
			console.log('HELD_WARM ' + JSON.stringify(out));
			for (const row of Object.values(out)) {
				expect(row.status).toBe(200);
				expect(row.committed).toEqual([]);
				expect(row.refused).toEqual([]);
			}
		},
		REQUEST_TIMEOUT
	);

	// the cold first render: its key_value upserts and watchdog inserts are refused by nobody and dropped
	it(
		'a cold anonymous render with writes dropped answers 200 and commits nothing',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const held = holdActive(await binaryOf(site));
				return render(site, '/user/login', get(''), held.take);
			});
			console.log('HELD_COLD ' + JSON.stringify(out));
			expect(out.status).toBe(200);
			expect(out.html).toBeGreaterThan(0);
			expect(out.refused).toEqual([]);
			expect(out.committed).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	// a signed-in admin page inserts into `queue`; the hold drops that write and still answers the page
	it(
		'a signed-in admin page answers 200 with its queue write dropped, not refused',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const cookie = await login(site);
				const held = holdActive(await binaryOf(site));
				held.takeDropped();
				const row = await render(site, '/admin/content', get(cookie), held.take);
				return { ...row, dropped: held.takeDropped() };
			});
			console.log('HELD_ADMIN ' + JSON.stringify(out));
			expect(out.status).toBe(200);
			expect(out.refused).toEqual([]);
			expect(out.committed).toEqual([]);
			expect(out.dropped).toContain('queue');
		},
		REQUEST_TIMEOUT
	);

	it(
		'logout confirm held: the session stays, the delete is refused and reported',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const cookie = await login(site);
				const page = (await site.runJson(
					renderPage('/user/logout/confirm', [], false, get(cookie))
				)) as Payload;
				const token = /name="form_token" value="([^"]+)"/.exec(String(page['html'] ?? ''));
				const held = holdActive(await binaryOf(site));
				held.take();
				const before = sessionCount(site);
				const act = await render(
					site,
					'/user/logout/confirm',
					post(
						`form_id=user_logout_confirm&op=Log+out&form_token=${encodeURIComponent(token?.[1] ?? '')}`,
						cookie
					),
					held.take
				);
				const after = sessionCount(site);
				const still = await render(site, '/admin/content', get(cookie), held.take);
				return { before, after, act, still: still.status };
			});
			console.log('HELD_LOGOUT ' + JSON.stringify(out));
			expect(out.after).toBe(out.before);
			expect(out.act.committed).toEqual([]);
			expect(
				out.act.refused.some((r) => r.kind === 'database' && /sessions/.test(r.detail))
			).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'control: the logout confirm without the hold deletes the session',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const cookie = await login(site);
				const page = (await site.runJson(
					renderPage('/user/logout/confirm', [], false, get(cookie))
				)) as Payload;
				const token = /name="form_token" value="([^"]+)"/.exec(String(page['html'] ?? ''));
				const before = sessionCount(site);
				site.writeTally = emptyTally();
				await site.runJson(
					renderPage(
						'/user/logout/confirm',
						[],
						false,
						post(
							`form_id=user_logout_confirm&op=Log+out&form_token=${encodeURIComponent(token?.[1] ?? '')}`,
							cookie
						)
					)
				);
				return { before, after: sessionCount(site) };
			});
			expect(out.after).toBeLessThan(out.before);
		},
		REQUEST_TIMEOUT
	);

	// a GET that acts: cron runs its own writes; the control shows the link really commits without the hold
	it(
		'cron GET held: nothing committed',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const key = cronKey(site);
				const held = holdActive(await binaryOf(site));
				held.take();
				return {
					key: key.length,
					row: await render(site, `/cron/${key}`, get(''), held.take)
				};
			});
			console.log('HELD_CRON ' + JSON.stringify(out));
			expect(out.key).toBeGreaterThan(0);
			expect(out.row.committed).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'control: cron GET without the hold commits authoritative rows',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const key = cronKey(site);
				site.writeTally = emptyTally();
				await site.runJson(renderPage(`/cron/${key}`, [], false, get('')));
				return authoritativeWrites(site.writeTally ?? emptyTally());
			});
			console.log('HELD_CRON_CONTROL ' + JSON.stringify(out));
			expect(out.length).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);

	// evidence for the discard list: which key_value rows an unheld cold render writes
	it(
		'probe: key_value rows a cold anonymous render writes',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const names = () =>
					(
						site.sql.exec('SELECT collection, name FROM key_value').toArray() as {
							collection: string;
							name: string;
						}[]
					).map((r) => `${r.collection}/${r.name}`);
				const before = new Set(names());
				await site.runJson(renderPage('/user/login', [], false, get('')));
				return names().filter((n) => !before.has(n));
			});
			console.log('HELD_KEY_VALUE ' + JSON.stringify(out));
			expect(Array.isArray(out)).toBe(true);
		},
		REQUEST_TIMEOUT
	);
});
