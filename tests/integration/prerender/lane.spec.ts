import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
	PRERENDER_GEN_KEY,
	prerenderSync,
	queueInstallPages,
	type PrerenderSync
} from '../../../src/do/prerender-copy';
import { drupalOp } from '../../../src/drupal/php/site';
import type { PrerenderResult } from '../../../src/ops/prerender/types';
import { replicaName } from '../../../src/ops/replica/routing';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { inObject, namedSite, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;
const PASS = 'cfw-Lane-Pass-7731';
const ORIGIN = 'https://do.local';

async function install(site: ServeDo): Promise<void> {
	// the copy is driven from the primary; the replica fixtures set the same flag
	(site.env as Record<string, unknown>).REPLICA_READ_ONLY = '0';
	await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
	await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			body: JSON.stringify({ adminPass: PASS, siteName: 'Lane' }),
			headers: { 'content-type': 'application/json' }
		})
	);
}

/** steps the primary's copy until the lane is current, summing the rows each step wrote */
async function syncToCurrent(
	primary: ReturnType<typeof namedSite>
): Promise<{ steps: number; copied: number }> {
	let cursor: unknown;
	let steps = 0;
	let copied = 0;
	for (;;) {
		const res = await primary.fetch('https://do.local/__prerender-sync', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ cursor })
		});
		const body = (await res.json()) as PrerenderSync;
		steps++;
		copied += body.copied;
		if (body.state === 'current') return { steps, copied };
		if (body.state === 'refused' || steps > 64)
			throw new Error(`sync ${body.state}: ${body.reason ?? `step ${steps}`}`);
		cursor = body.cursor;
	}
}

describe('prerender lane: a separate object copied from a primary with data', () => {
	it(
		'a later Drupal content save makes the lane behind, and the next sync copies it again',
		async () => {
			const name = `lane-save-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);
			await syncToCurrent(primary);

			const current = await syncToCurrent(primary);
			const saved = await inObject(primary, (s: ServeDo) =>
				s.runJson(
					drupalOp(
						`$n = \\Drupal\\node\\Entity\\Node::create(['type' => 'page', 'title' => 'Lane save', 'status' => 1]); $n->save(); $out['nid'] = (int) $n->id();`
					)
				)
			);
			const marks = async (s: ServeDo) => {
				const site = s as unknown as SitePhpDurableObject;
				// a save made outside a request is sealed by the next copy step, so seal it to read it
				await site.sealGeneration();
				return {
					lane: site.metaGet(PRERENDER_GEN_KEY) ?? '',
					primary: String(site.copyableGeneration())
				};
			};
			const behind = await inObject(primary, marks);
			const again = await syncToCurrent(primary);
			const caughtUp = await inObject(primary, marks);

			expect(typeof saved['nid']).toBe('number');
			expect(current.copied).toBe(0);
			// the mark is `commit:identity:page`
			expect(behind.lane.split(':')[0]).not.toBe(behind.primary);
			// the save is all in the replication log, so the lane replays it and copies no rows
			expect(again.copied).toBe(0);
			expect(caughtUp.lane.split(':')[0]).toBe(caughtUp.primary);
		},
		REQUEST_TIMEOUT
	);

	it(
		'the install queues the front page and the pages it links to',
		async () => {
			const name = `lane-install-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, install);

			const queued = await inObject(primary, async (s: ServeDo) => {
				const site = s as unknown as SitePhpDurableObject;
				const ns = site.env.PRERENDER_LANES as DurableObjectNamespace;
				await prerenderSync(site);
				// the lane boots on its first crawl, so one is made before the call under test
				const answer = await ns
					.get(ns.idFromName(replicaName(name, 1)))
					.fetch('https://do.local/__prerender', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							jobs: [{ path: '/', reason: 'install', priority: 0, depth: 0 }],
							headers: [['host', 'do.local']],
							origin: ORIGIN
						})
					});
				const rendered = ((await answer.json()) as PrerenderResult).rendered.length;
				const paths = await queueInstallPages(site, new URL(ORIGIN));
				const rows = s.sql.exec('SELECT path FROM cfw_fill_queue').toArray() as {
					path: string;
				}[];
				return { rendered, paths, queue: rows.map((r) => r.path) };
			});

			expect(queued.rendered).toBeGreaterThan(0);
			expect(queued.queue).toContain('/');
			expect(queued.paths).toEqual(queued.queue);
		},
		REQUEST_TIMEOUT
	);
});

describe('prerender lane: one render at a time', () => {
	it('makes the alarm render wait while the gate is held', async () => {
		const lane = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace })
			.PRERENDER_LANES;
		const stub = lane.get(lane.idFromName('gated-lane'));
		const seen = await runInDurableObject(stub, async (instance) => {
			const object = instance as unknown as SitePhpDurableObject & {
				drainOne: () => Promise<number | undefined>;
				alarm: () => Promise<void>;
			};
			let release!: () => void;
			const held = object.gate.run(
				() => new Promise<void>((resolve) => (release = resolve)),
				'test'
			);
			let started = false;
			object.drainOne = async () => {
				started = true;
				return undefined;
			};
			const fired = object.alarm();
			await new Promise((resolve) => setTimeout(resolve, 20));
			const early = started;
			release();
			await Promise.all([held, fired]);
			return { early, started };
		});
		expect(seen).toEqual({ early: false, started: true });
	});
});
