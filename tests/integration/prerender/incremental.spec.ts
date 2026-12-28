import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { PrerenderSync } from '../../../src/do/prerender-copy';
import { UNLOGGED_KEY } from '../../../src/do/prerender-unlogged';
import { drupalOp } from '../../../src/drupal/php/site';
import { replicaName } from '../../../src/ops/replica/routing';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { inObject, namedSite, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;

const asSite = (s: ServeDo) => s as unknown as SitePhpDurableObject;

async function install(site: ServeDo): Promise<void> {
	const vars = site.env as Record<string, unknown>;
	vars.REPLICA_READ_ONLY = '0';
	vars.PRERENDER = '1';
	await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
	await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			body: JSON.stringify({ adminPass: 'cfw-Lane-Pass-7731', siteName: 'Before' }),
			headers: { 'content-type': 'application/json' }
		})
	);
}

async function sync(primary: ReturnType<typeof namedSite>): Promise<number> {
	let cursor: unknown;
	let copied = 0;
	for (let step = 0; step < 64; step++) {
		const res = await primary.fetch('https://do.local/__prerender-sync', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ cursor })
		});
		const body = (await res.json()) as PrerenderSync;
		copied += body.copied;
		if (body.state === 'current') return copied;
		if (body.state === 'refused') throw new Error(body.reason ?? 'refused');
		cursor = body.cursor;
	}
	throw new Error('the copy never finished');
}

const run = (primary: ReturnType<typeof namedSite>, php: string) =>
	inObject(primary, (s: ServeDo) => s.runJson(drupalOp(php)));

function laneOf(name: string): DurableObjectStub {
	const lanes = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace }).PRERENDER_LANES;
	return lanes.get(lanes.idFromName(replicaName(name, 1)));
}

const laneRows = (name: string, sql: string) =>
	inObject(laneOf(name), (s: ServeDo) => asSite(s).sql.exec(sql).toArray());

const CREATE_NODE = `$n = \\Drupal\\node\\Entity\\Node::create(['type' => 'page', 'title' => 'From the log', 'status' => 1]); $n->save(); $out['nid'] = (int) $n->id();`;

describe('keeping the prerender lane current', () => {
	it(
		'applies the log after a save, and copies in full once something bypassed it',
		async () => {
			const name = `lane-log-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			const full = await sync(primary);

			// what the claim and first copy left marked must not decide the next step
			await inObject(primary, (s: ServeDo) => asSite(s).metaSet(UNLOGGED_KEY, ''));
			const saved = await run(primary, CREATE_NODE);
			const marked = await inObject(primary, (s: ServeDo) => asSite(s).metaGet(UNLOGGED_KEY));
			const incremental = await sync(primary);
			const titles = await laneRows(name, 'SELECT title FROM node_field_data');

			// a role removal and a sign-out move the identity; the log has to carry both to the lane
			await inObject(primary, (s: ServeDo) => {
				asSite(s).execSql(
					'INSERT INTO "sessions" ("uid", "sid", "hostname", "timestamp", "session") VALUES (?, ?, ?, ?, ?)',
					[1, 'gone-session', '127.0.0.1', 1, '']
				);
				asSite(s).execSql(
					'INSERT INTO "user__roles" ("bundle", "deleted", "entity_id", "revision_id", "langcode", "delta", "roles_target_id") VALUES (?, ?, ?, ?, ?, ?, ?)',
					['user', 0, 1, 1, 'en', 7, 'editor']
				);
			});
			await sync(primary);
			await inObject(primary, (s: ServeDo) => {
				asSite(s).execSql('DELETE FROM "sessions" WHERE "sid" = ?', ['gone-session']);
				asSite(s).execSql(
					'DELETE FROM "user__roles" WHERE "entity_id" = ? AND "roles_target_id" = ?',
					[1, 'editor']
				);
			});
			const revoked = await sync(primary);
			const left = await laneRows(
				name,
				`SELECT (SELECT COUNT(*) FROM sessions WHERE sid = 'gone-session') AS s,
				 (SELECT COUNT(*) FROM user__roles WHERE roles_target_id = 'editor') AS r`
			);
			console.log('LANE_REVOKE ' + JSON.stringify({ revoked, left }));
			expect(revoked).toBe(0);
			expect(left).toEqual([{ s: 0, r: 0 }]);

			await inObject(primary, (s: ServeDo) =>
				asSite(s).metaSet(UNLOGGED_KEY, 'a_table_the_log_skips')
			);
			await run(primary, CREATE_NODE);
			const again = await sync(primary);

			// the keeper records saves by page generation, so a plan has to be stamped with it
			const stamped = (await (
				await primary.fetch('https://do.local/__prerender-sync', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}'
				})
			).json()) as PrerenderSync;
			const pageGeneration = await inObject(primary, (s: ServeDo) => asSite(s).generation());
			expect(stamped.generation).toBe(pageGeneration);

			console.log(
				'LANE_LOG ' + JSON.stringify({ full, marked, incremental, again, saved, titles })
			);
			expect(typeof saved['nid']).toBe('number');
			expect(full).toBeGreaterThan(0);
			expect(marked || '').toBe('');
			expect(incremental).toBe(0);
			expect(titles.map((r) => (r as { title: string }).title)).toContain('From the log');
			expect(again).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);
});
