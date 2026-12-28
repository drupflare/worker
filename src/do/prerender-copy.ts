import type { PrerenderResult } from '../ops/prerender/types';
import { applyRecord, type LogRecord } from '../ops/replica/replication-log';
import type { ProvisionCursor } from '../ops/replica/restore';
import { replicaName } from '../ops/replica/routing';
import { fingerprintState, readStateRows } from '../ops/replica/state-fingerprint';
import type { SitePhpDurableObject } from '../site-do';
import { identityOf } from './fence';
import { COMMIT_SEQ_KEY } from './keys';
import type { PrerenderEnv } from './prerender-lane';
import { clearUnlogged, UNLOGGED_KEY } from './prerender-unlogged';
import { provisionLane } from './replica/pool';

/** rows copied into the prerender lane per invocation, the same bound a pool lane copy uses */
export const PRERENDER_COPY_BUDGET = 4_000;

/** the primary generation the prerender lane was last copied at; a crawl runs only while it matches */
export const PRERENDER_GEN_KEY = 'prerender_lane_gen';

/** the mark a copy in progress started at; a step that finds the primary elsewhere starts over */
export const PRERENDER_COPY_MARK = 'prerender_lane_copy_mark';

/** the lane route that applies log records the primary sends it */
export const PRERENDER_APPLY_PATH = '/__prerender-apply';

/** records one catch-up may carry; a longer gap is copied in full */
const LOG_RECORDS_MAX = 200;

/** the lane route that empties its caches and restarts its interpreter */
export const PRERENDER_FRESH_PATH = '/__prerender-fresh';

/** copy steps one caller spends bringing the lane current before it gives up for this visit */
export const SYNC_STEPS = 16;

/** what one step of the copy answered: `current` may crawl, `copying` needs another step, `refused` ends it */
export interface PrerenderSync {
	state: 'current' | 'copying' | 'refused';
	copied: number;
	cursor?: ProvisionCursor;
	reason?: string;
	/** the primary's sealed generation and identity the lane now matches, when current */
	generation?: number;
	identity?: number;
}

/** whether a crawl runs at all: off unless `PRERENDER=1` and the lane binding is set */
export function prerenderOn(env: PrerenderEnv | undefined): boolean {
	return String(env?.PRERENDER ?? '') === '1' && env?.PRERENDER_LANES !== undefined;
}

const steps = new WeakMap<SitePhpDurableObject, Promise<unknown>>();

/**
 * Brings the prerender lane up to the primary's generation, one bounded copy step per call.
 *
 * A lane is current only when the generation it was last copied at equals the primary's sealed one,
 * so a save makes it behind until it has caught up from the log or been copied again. Steps run one
 * at a time: two copies into one lane leave it marked as interrupted.
 */
export function prerenderSync(
	site: SitePhpDurableObject,
	cursor?: ProvisionCursor
): Promise<PrerenderSync> {
	const next = (steps.get(site) ?? Promise.resolve()).then(() => syncStep(site, cursor));
	steps.set(
		site,
		next.catch(() => undefined)
	);
	return next;
}

async function syncStep(
	site: SitePhpDurableObject,
	cursor: ProvisionCursor | undefined
): Promise<PrerenderSync> {
	const ns = site.env?.PRERENDER_LANES;
	if (ns === undefined)
		return { state: 'refused', copied: 0, reason: 'no PRERENDER_LANES binding' };
	const start = await copyMark(site);
	const name = site.ctx.id.name ?? '';
	if (cursor === undefined) {
		const held = site.metaGet(PRERENDER_GEN_KEY);
		if (held === start.mark) return current(start);
		// the log covers the gap only when the generation moved and nothing bypassed the log; an
		// identity that moved on its own, or a write the log skips, needs the rows copied again
		const from = Number(held?.split(':')[0] ?? Number.NaN);
		if (start.commit > from && !site.metaGet(UNLOGGED_KEY)) {
			if (await catchUp(site, ns, name, from, start.commit)) {
				site.metaSet(PRERENDER_GEN_KEY, start.mark);
				return current(start);
			}
		}
		clearUnlogged(site);
		site.metaSet(PRERENDER_COPY_MARK, start.mark);
	} else if (site.metaGet(PRERENDER_COPY_MARK) !== start.mark) {
		// the primary moved under a copy in progress; the copy starts over from the new mark
		site.metaSet(PRERENDER_COPY_MARK, start.mark);
		return { state: 'copying', copied: 0 };
	}
	const out = await provisionLane(site, 1, cursor, PRERENDER_COPY_BUDGET, ns);
	if (!out.ok) {
		if (out.torn) return { state: 'copying', copied: out.copied ?? 0 };
		return { state: 'refused', copied: 0, reason: out.reason };
	}
	if (out.done) {
		// a move during the last step means the rows copied may not be the ones the mark names
		if ((await copyMark(site)).mark !== start.mark)
			return { state: 'copying', copied: out.copied ?? 0 };
		await freshen(ns, name);
		site.metaSet(PRERENDER_GEN_KEY, start.mark);
		return { ...current(start), copied: out.copied ?? 0 };
	}
	return { state: 'copying', copied: out.copied ?? 0, cursor: out.cursor };
}

/**
 * Sends the lane the log records from `from` to `target`; false sends the caller to a full copy.
 *
 * The records are pushed rather than pulled: a lane that called back would be calling a primary that
 * is waiting on it.
 */
async function catchUp(
	site: SitePhpDurableObject,
	ns: DurableObjectNamespace,
	name: string,
	from: number,
	target: number
): Promise<boolean> {
	const records = site.replicationRecords(from, LOG_RECORDS_MAX);
	if (records.at(-1)?.generation !== target) return false;
	const lane = ns.get(ns.idFromName(replicaName(name, 1)));
	const res = await lane.fetch(`https://do.local${PRERENDER_APPLY_PATH}`, {
		method: 'POST',
		body: JSON.stringify({ records })
	});
	return res.ok;
}

/**
 * Applies log records on the lane and checks the result against the primary's state fingerprint.
 *
 * A record refuses a gap or an overflow, so any failure leaves the caller to copy in full.
 */
export async function applyLogToLane(
	lane: SitePhpDurableObject,
	records: LogRecord[]
): Promise<boolean> {
	try {
		for (const record of records) {
			const out = applyRecord(lane.logStore(), record, {
				localSchema: lane.packGeneration()
			});
			if (out.action === 'refuse') return false;
		}
	} catch {
		return false;
	}
	const last = records.at(-1);
	if (last === undefined) return false;
	const rows = readStateRows((sql) => lane.sql.exec(sql).toArray()).rows;
	if ((await fingerprintState(rows)) !== last.fingerprint) return false;
	lane.metaSet(COMMIT_SEQ_KEY, last.generation);
	lane.purgeAfterApply();
	return true;
}

/** drops what the lane derived from the rows it held before */
async function freshen(ns: DurableObjectNamespace, name: string): Promise<void> {
	const lane = ns.get(ns.idFromName(replicaName(name, 1)));
	const res = await lane.fetch(`https://do.local${PRERENDER_FRESH_PATH}`, { method: 'POST' });
	if (!res.ok) throw new Error(`prerender: the lane kept its old caches (${res.status})`);
}

/** what the lane was copied at: the log position, the page generation and the identity */
type CopyMark = { mark: string; commit: number; page: number; identity: number };

/**
 * The primary's log position, identity and page generation as one mark.
 *
 * The log is followed by commit sequence, while the keeper records saves by page generation, so a
 * plan is stamped with the latter. An identity change without a save moves only the identity.
 */
async function copyMark(site: SitePhpDurableObject): Promise<CopyMark> {
	await site.sealGeneration();
	const commit = site.copyableGeneration();
	const identity = identityOf(site);
	const page = site.generation();
	return { mark: `${commit}:${identity}:${page}`, commit, page, identity };
}

function current(at: CopyMark): PrerenderSync {
	return { state: 'current', copied: 0, generation: at.page, identity: at.identity };
}

/** the `/__prerender-sync` route on the primary: one copy step, 409 when the lane cannot be copied */
export async function prerenderSyncRoute(
	site: SitePhpDurableObject,
	request: Request
): Promise<Response> {
	if (request.method !== 'POST') {
		return Response.json({ error: 'prerender-sync is a POST' }, { status: 405 });
	}
	const body = (await request.json().catch(() => ({}))) as { cursor?: ProvisionCursor };
	const out = await prerenderSync(site, body.cursor);
	return Response.json(out, { status: out.state === 'refused' ? 409 : 200 });
}

/**
 * Queues the front page and the pages it links to into the fill queue, once a claim has installed the site.
 *
 * The lane renders the front page at depth 0 and its direct links at depth 1; the fill renders what
 * is queued, anonymously, so no plan is needed. Nothing is queued unless the lane is current.
 * @returns the paths queued
 */
export async function queueInstallPages(
	site: SitePhpDurableObject,
	origin: URL
): Promise<string[]> {
	const ns = site.env?.PRERENDER_LANES;
	const name = site.ctx.id.name;
	if (ns === undefined || name === undefined) return [];
	let cursor: ProvisionCursor | undefined;
	let current = false;
	for (let step = 0; step < SYNC_STEPS && !current; step++) {
		const out = await prerenderSync(site, cursor);
		if (out.state === 'refused') return [];
		current = out.state === 'current';
		cursor = out.cursor;
	}
	if (!current) return [];
	const res = await ns
		.get(ns.idFromName(replicaName(name, 1)))
		.fetch('https://do.local/__prerender', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				jobs: [{ path: '/', reason: 'install', priority: 0, depth: 0 }],
				headers: [['host', origin.host]],
				origin: origin.origin
			})
		});
	if (!res.ok) return [];
	const result = (await res.json()) as PrerenderResult;
	const paths = [
		...new Set(
			result.rendered
				.filter(
					({ job, replies }) =>
						job.depth <= 1 &&
						replies.some((r) => r.status === 200 && r.refused.length === 0)
				)
				.map(({ job }) => job.path)
		)
	];
	for (const path of paths) site.enqueueRefill(path);
	return paths;
}
