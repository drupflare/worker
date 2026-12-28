/**
 * A helper lane that renders the pages a signed-in visitor is likely to open next, with every effect held.
 *
 * The primary does not run these renders. After a signed-in answer the front worker asks this lane for the
 * pages the core crawls from the visitor's page, and records each reply as a sample of the compiled plan under
 * the visitor's own session. Renders run through the held renderer, so a render that tries an effect is refused and
 * reported rather than done. Only a Drupal site has a renderer here; other CMSes answer 501 and record nothing.
 * @module
 */
import { gzipSync, strToU8 } from 'fflate';
import { renderPage } from '../drupal/php/site';
import { SESSION_DEFAULT_MAX_AGE_S } from '../ops/cron';
import { RECENT_MS } from '../ops/edge/keeper';
import type { KeptPlan } from '../ops/edge/keeper-types';
import { cookieFingerprint, pageTagsOf, rotatesSession } from '../ops/edge/plan';
import { ROLES_HEADER, sessionCookieValue } from '../ops/meters/auth-budget';
import { moduleHeadersOf } from '../ops/module/headers';
import { runPrerender, splitSameOriginAnchors } from '../ops/prerender/core';
import type {
	PrerenderBudget,
	PrerenderJob,
	PrerenderReason,
	PrerenderReply,
	PrerenderResult,
	Renderer
} from '../ops/prerender/types';
import {
	compilePlan,
	fillSlots,
	generatorAgrees,
	planExplainsBoth,
	sessionCsrf,
	sessionTokensOf,
	unservableSlots,
	type RenderPlan
} from '../ops/render-plan';
import { drupalSessionRowId } from '../ops/replica/policy';
import type { LogRecord } from '../ops/replica/replication-log';
import type { RestoreChunk } from '../ops/replica/restore';
import { replicaName } from '../ops/replica/routing';
import { SitePhpDurableObject } from '../site-do';
import type { FrontContext, SiteWorkerEnv } from '../site/types';
import { cmsOf } from '../util/cms';
import { fenceStub } from './fence';
import {
	applyLogToLane,
	PRERENDER_APPLY_PATH,
	PRERENDER_FRESH_PATH,
	prerenderOn,
	type PrerenderSync
} from './prerender-copy';
import { heldRenderer } from './prerender/held';
import { joomlaRenderer, joomlaSession } from './prerender/joomla';
import { headersOf, RENDER_USER } from './prerender/payload';
import { wordpressRenderer, wordpressSession } from './prerender/wordpress';

/** the budget one crawl spends; unmeasured, so it stays small until the economics say otherwise */
export const PRERENDER_BUDGET: PrerenderBudget = {
	maxRenders: 12,
	maxDepth: 2,
	maxPerPage: 6,
	rendersPerJob: 3
};

export { prerenderOn };

/** the path on the lane object that answers a crawl */
export const PRERENDER_PATH = '/__prerender';

/** paths that tried to act, kept per lane object so a crawl stops asking them to act again */
const REMEMBER_LIMIT = 256;

/** a finished job may be queued again by a miss after this long, so a refused page is not rendered on every view */
export const REQUEUE_AFTER_MS = 60_000;
/** a copy that is still behind retries the queue after this long */
const QUEUE_RETRY_MS = 1_000;
/** how long a "current" answer from the primary is trusted before the next render asks again */
const COPY_TRUST_MS = 5_000;
/** pages queued per session, counting the visited page and its links */
const QUEUE_PER_SESSION = 12;

const QUEUE_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS cfw_pr_session (session TEXT PRIMARY KEY, site TEXT NOT NULL,
	 witness TEXT NOT NULL, origin TEXT NOT NULL, host TEXT NOT NULL, seen INTEGER NOT NULL) WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS cfw_pr_job (session TEXT NOT NULL, path TEXT NOT NULL, state TEXT NOT NULL,
	 depth INTEGER NOT NULL, at INTEGER NOT NULL, visitor_tags TEXT, outcome TEXT, reason TEXT,
	 renders INTEGER, wall_ms INTEGER, rows INTEGER, raw INTEGER, stored INTEGER,
	 PRIMARY KEY (session, path)) WITHOUT ROWID`
];

const QUEUE_ROUTES = new Set([
	'/__prerender-enqueue',
	'/__prerender-requeue',
	'/__prerender-end',
	'/__prerender-queue'
]);

/** a visit that missed its plan asks for a render of its page; `ownTags` is the visitor's own cache tag header, '' when it had none */
export interface EnqueueRequest {
	site: string;
	path: string;
	witness: string;
	origin: string;
	host: string;
	ownTags: string;
}

/** a save ended these plans; each pair names a session and a path the lane may render again for it */
export interface RequeueRequest {
	pairs: { session: string; path: string }[];
}

type QueuedJob = {
	session: string;
	path: string;
	depth: number;
	visitor_tags: string | null;
	site: string;
	witness: string;
	origin: string;
	host: string;
};

/** a crawl as the lane receives it: the start jobs, the headers every render carries, and the origin they resolve against */
export interface PrerenderRequest {
	jobs: PrerenderJob[];
	headers: [string, string][];
	origin: string;
}

/** the lane's runner: the core over the held renderer, or undefined when this lane has no renderer for the CMS */
export type LaneRunner = (
	lane: SitePhpDurableObject,
	request: PrerenderRequest,
	known: readonly string[]
) => Promise<PrerenderResult | undefined>;

/** the environment the crawl reads: the flag and the lane binding, both optional */
export type PrerenderEnv = Pick<
	SiteWorkerEnv,
	'PRERENDER' | 'PRERENDER_LANES' | 'PAGE_KV' | 'PAGE_KV_ENABLED' | 'PAGE_KV_TTL'
>;

const REASONS: readonly PrerenderReason[] = ['install', 'login', 'link', 'save'];
const remembered = new Set<string>();

/** the lane object: the site class with its own binding, answering crawls and the render queue */
export class PrerenderLane extends SitePhpDurableObject {
	/** the version of the rows being restored, on a CMS whose copy never migrates to learn it */
	private restoring?: string;

	override packGeneration(): string | undefined {
		return this.restoring ?? super.packGeneration();
	}

	/** a WordPress or Joomla copy creates its tables from the primary's, so it takes their version */
	override applyRestoreChunk(chunk: RestoreChunk) {
		if (cmsOf(this.env as SiteWorkerEnv) !== 'drupal') this.restoring = chunk.schemaVersion;
		try {
			return super.applyRestoreChunk(chunk);
		} finally {
			this.restoring = undefined;
		}
	}

	/** the mandatory values are Drupal's, so a WordPress or Joomla copy is complete without them */
	override mandatoryGap(): string[] {
		return cmsOf(this.env as SiteWorkerEnv) === 'drupal' ? super.mandatoryGap() : [];
	}

	override async fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url);
		// every path that runs or resets the interpreter takes the gate; two in one isolate reset it
		if (pathname === PRERENDER_FRESH_PATH && request.method === 'POST') {
			return this.gate.run(async () => this.freshen(), 'prerender');
		}
		if (pathname === PRERENDER_APPLY_PATH && request.method === 'POST') {
			const { records } = await request.json<{ records: LogRecord[] }>();
			return this.gate.run(async () => {
				if (!(await applyLogToLane(this, records))) {
					return Response.json({ applied: false }, { status: 409 });
				}
				return this.freshen();
			}, 'prerender');
		}
		if (pathname === PRERENDER_PATH) {
			return this.gate.run(() => prerenderAction(this, request), 'prerender');
		}
		if (QUEUE_ROUTES.has(pathname)) return this.queueAction(pathname, request);
		return super.fetch(request);
	}

	/**
	 * Empties the lane's caches and restarts its interpreter after its rows changed underneath them.
	 *
	 * Drupal drops config and discovery entries directly rather than by tag, and those drops are not
	 * in the replication log, so a kept entry would render the old value.
	 */
	private freshen(): Response {
		const bins = this.tableNames().filter((table) => table.startsWith('cache_'));
		for (const table of bins) this.sql.exec(`DELETE FROM "${table}"`);
		this.resetPhp();
		return Response.json({ bins: bins.length });
	}

	/**
	 * Drains one queued job per alarm and re-arms while jobs remain.
	 *
	 * It does not run the site's alarm chain: this object is a copy, and that chain sends mail and calls.
	 */
	override async alarm(): Promise<void> {
		this.trace.push(`alarm ${Date.now()}`);
		let again: number | undefined;
		try {
			again = await this.gate.run(() => this.drainOne(), 'prerender');
		} catch (e) {
			this.trace.push(`threw ${String((e as Error)?.stack ?? e).slice(0, 300)}`);
			throw e;
		}
		this.trace.push(`drained ${again === undefined ? 'nothing' : `again in ${again}`}`);
		if (again !== undefined) await this.storage.setAlarm(Date.now() + again);
	}

	/** what the queue did lately, in order; the object's own log, read through the queue view */
	private trace: string[] = [];
	/**
	 * Where the primary's copy into this object stands. Cleared by an enqueue or a requeue, since a save makes the
	 * copy behind again. It is in memory only: an evicted isolate syncs again before its next render.
	 */
	private copyState?: {
		state: 'pending' | 'copying' | 'current' | 'refused';
		cursor?: unknown;
		reason?: string;
		generation?: number;
		identity?: number;
		/** when the primary last said this copy is current */
		at?: number;
	};

	/**
	 * Starts one copy step against the primary, behind `waitUntil`.
	 *
	 * The alarm must not await the primary: the primary's copy writes back into this object, and an alarm that
	 * waits on that write never finishes. The next alarm reads the state this step leaves.
	 */
	private startCopyStep(site: string): void {
		const primary = (this.env as SiteWorkerEnv).SITE;
		if (primary === undefined) {
			this.copyState = { state: 'refused', reason: 'no primary binding' };
			return;
		}
		const cursor = this.copyState?.cursor;
		this.copyState = { state: 'pending', cursor };
		this.ctx.waitUntil(this.copyStepRun(primary, site, cursor));
	}

	private async copyStepRun(
		primary: DurableObjectNamespace,
		site: string,
		cursor: unknown
	): Promise<void> {
		try {
			const res = await primary
				.get(primary.idFromName(site))
				.fetch('https://do.local/__prerender-sync', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ cursor })
				});
			const body = (await res.json()) as PrerenderSync;
			this.copyState =
				body.state === 'current'
					? {
							state: 'current',
							generation: body.generation,
							identity: body.identity,
							at: Date.now()
						}
					: body.state === 'refused'
						? { state: 'refused', reason: body.reason ?? 'refused' }
						: { state: 'copying', cursor: body.cursor };
		} catch {
			this.copyState = { state: 'copying', cursor };
		}
	}

	private async queueAction(pathname: string, request: Request): Promise<Response> {
		this.ensureQueue();
		if (pathname === '/__prerender-queue') {
			const alarm = await this.ctx.storage.getAlarm();
			return Response.json({
				alarm,
				trace: this.trace.slice(-20),
				jobs: this.ctx.storage.sql.exec(QUEUE_VIEW).toArray()
			});
		}
		if (request.method !== 'POST') {
			return Response.json({ error: 'prerender queue is a POST' }, { status: 405 });
		}
		const body = await request.json().catch(() => undefined);
		const now = Date.now();
		if (pathname === '/__prerender-enqueue') {
			if (!isEnqueue(body)) return Response.json({ error: 'bad enqueue' }, { status: 400 });
			await this.enqueue(body, now);
			return Response.json({ ok: true });
		}
		if (pathname === '/__prerender-requeue') {
			if (!isRequeue(body)) return Response.json({ error: 'bad requeue' }, { status: 400 });
			await this.requeue(body.pairs, now);
			return Response.json({ ok: true });
		}
		if (typeof (body as { witness?: unknown })?.witness !== 'string') {
			return Response.json({ error: 'bad end' }, { status: 400 });
		}
		await this.endSession((body as { witness: string }).witness);
		return Response.json({ ok: true });
	}

	private ensureQueue(): void {
		for (const statement of QUEUE_SCHEMA) this.ctx.storage.sql.exec(statement);
	}

	private async enqueue(body: EnqueueRequest, now: number): Promise<void> {
		this.copyState = undefined;
		const session = await cookieFingerprint(body.witness);
		const sql = this.ctx.storage.sql;
		sql.exec(
			`INSERT INTO cfw_pr_session VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(session) DO UPDATE SET witness = excluded.witness, origin = excluded.origin,
			 host = excluded.host, site = excluded.site, seen = excluded.seen`,
			session,
			body.site,
			body.witness,
			body.origin,
			body.host,
			now
		);
		// a queued job is deduplicated; a finished one waits out REQUEUE_AFTER_MS before a miss queues it again
		sql.exec(
			`INSERT INTO cfw_pr_job (session, path, state, depth, at, visitor_tags)
			 VALUES (?, ?, 'queued', 0, ?, ?)
			 ON CONFLICT(session, path) DO UPDATE SET state = 'queued', depth = 0,
			 at = excluded.at, visitor_tags = excluded.visitor_tags
			 WHERE cfw_pr_job.state = 'done' AND cfw_pr_job.at < ?`,
			session,
			body.path,
			now,
			body.ownTags,
			now - REQUEUE_AFTER_MS
		);
		await this.armQueue(now);
	}

	private async requeue(pairs: RequeueRequest['pairs'], now: number): Promise<void> {
		this.copyState = undefined;
		const sql = this.ctx.storage.sql;
		for (const { session, path } of pairs) {
			sql.exec(
				`INSERT INTO cfw_pr_job (session, path, state, depth, at, visitor_tags)
				 SELECT session, ?, 'queued', 0, ?, NULL FROM cfw_pr_session WHERE session = ? AND true
				 ON CONFLICT(session, path) DO UPDATE SET state = 'queued', depth = 0,
				 at = excluded.at, visitor_tags = NULL WHERE cfw_pr_job.state <> 'queued'`,
				path,
				now,
				session
			);
		}
		await this.armQueue(now);
	}

	/** drops a signed-out session's cookie and its queued jobs; finished jobs stay until the sweep */
	private async endSession(witness: string): Promise<void> {
		const session = await cookieFingerprint(witness);
		this.ctx.storage.sql.exec(
			"DELETE FROM cfw_pr_job WHERE session = ? AND state = 'queued'",
			session
		);
		this.ctx.storage.sql.exec('DELETE FROM cfw_pr_session WHERE session = ?', session);
	}

	private async armQueue(now: number): Promise<void> {
		const at = await this.ctx.storage.getAlarm();
		this.trace.push(`arm ${now} pending ${at}`);
		if (at === null || at > now + 1_000) await this.storage.setAlarm(now + 1);
	}

	/** drops sessions unseen for {@link RECENT_MS} with their cookies, and finished jobs of that age */
	private sweep(now: number): void {
		const cut = now - RECENT_MS;
		const sql = this.ctx.storage.sql;
		sql.exec(
			'DELETE FROM cfw_pr_job WHERE session IN (SELECT session FROM cfw_pr_session WHERE seen < ?)',
			cut
		);
		sql.exec('DELETE FROM cfw_pr_session WHERE seen < ?', cut);
		sql.exec("DELETE FROM cfw_pr_job WHERE state = 'done' AND at < ?", cut);
	}

	/**
	 * Renders the oldest queued job's page twice under its session, keeps the plan when the proofs pass, and
	 * queues its same-origin links one level down.
	 *
	 * @returns the delay before the next drain, or undefined when nothing is queued
	 */
	private async drainOne(): Promise<number | undefined> {
		this.ensureQueue();
		const now = Date.now();
		this.sweep(now);
		const next = this.ctx.storage.sql.exec(QUEUED_NEXT).toArray()[0] as QueuedJob | undefined;
		if (next === undefined) return undefined;
		if (this.copyState?.state === 'refused') {
			this.finish(next, 'refused', `copy: ${this.copyState.reason}`, null, now);
			this.copyState = undefined;
			return 1;
		}
		const synced = this.copyState;
		// a copy is trusted for COPY_TRUST_MS: a role or session change on the primary moves its identity, and a
		// plan rendered from an older copy would carry the old identity
		if (
			synced?.state !== 'current' ||
			synced.generation === undefined ||
			synced.identity === undefined ||
			synced.at === undefined ||
			Date.now() - synced.at >= COPY_TRUST_MS
		) {
			if (synced?.state !== 'pending') this.startCopyStep(next.site);
			return QUEUE_RETRY_MS;
		}
		await this.ensurePhp();
		// the primary renders with the site's canonical origin, not the request's; the copy pins it here
		const origin = this.canonicalOrigin() || next.origin;
		const renderer = laneRenderer(this, origin);
		if (renderer === undefined) {
			this.finish(next, 'refused', 'no renderer for this CMS', null, now);
			return 1;
		}
		const started = Date.now();
		const rows0 = this.rowsWritten ?? 0;
		const job: PrerenderJob = {
			path: next.path,
			reason: 'link',
			priority: 0,
			depth: next.depth
		};
		const headers: [string, string][] = [
			['host', new URL(origin).host],
			['cookie', next.witness]
		];
		const replies: PrerenderReply[] = [];
		try {
			// the first render of a page can differ (it writes, or warms a route), so the proofs read the last two
			for (let i = 0; i < PRERENDER_BUDGET.rendersPerJob; i++) {
				replies.push(await renderer.render(job, headers));
			}
		} catch (e) {
			this.finish(
				next,
				'error',
				[(e as Error)?.message ?? e, (e as { cause?: Error })?.cause?.message]
					.filter(Boolean)
					.join(': '),
				null,
				now,
				started,
				rows0
			);
			return 1;
		}
		const warm = replies.slice(-2);
		const verdict = judgeRenders(warm, next.path, next.witness, next.visitor_tags ?? undefined);
		if (!verdict.ok) {
			if (replies.some((r) => r.refused.length > 0)) remember(next.path);
			this.finish(next, 'refused', verdict.reason, null, now, started, rows0);
			this.enqueueLinks(next, warm[1], headers, now);
			return 1;
		}
		const session = await this.sessionOf(next.witness, now);
		if (session === undefined) {
			this.finish(next, 'refused', 'the session user is unknown', null, now, started, rows0);
			return 1;
		}
		// a render signed in as someone else, or as nobody, is not this visitor's page
		if (warm.some((reply) => headerOf(reply.headers, RENDER_USER) !== session.user)) {
			this.finish(
				next,
				'refused',
				'the render was not signed in as the session user',
				null,
				now,
				started,
				rows0
			);
			return 1;
		}
		const fence = fenceStub(this.env as SiteWorkerEnv, next.site);
		if (fence === undefined) {
			this.finish(next, 'refused', 'no fence binding', null, now, started, rows0);
			return 1;
		}
		const kept: KeptPlan = {
			session: next.session,
			user: session.user,
			path: next.path,
			plan: verdict.plan,
			tokens: verdict.tokens,
			tags: verdict.tags,
			generation: synced.generation,
			identity: synced.identity,
			expires: session.expires
		};
		const put = await fence.fetch('https://fence/put', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(kept)
		});
		const stored = put.ok && (await put.json<{ stored: boolean }>()).stored === true;
		const raw = strToU8(JSON.stringify({ plan: verdict.plan, tokens: verdict.tokens })).length;
		const packed = gzipSync(
			strToU8(JSON.stringify({ plan: verdict.plan, tokens: verdict.tokens }))
		).length;
		this.finish(
			next,
			stored ? 'stored' : 'refused',
			stored ? null : 'keeper refused the plan',
			{ raw, stored: packed },
			now,
			started,
			rows0
		);
		this.enqueueLinks(next, warm[1], headers, now);
		return 1;
	}

	/**
	 * Whose session this is and when its plans stop, read from the lane's copy; undefined when it
	 * cannot be read.
	 *
	 * Only Drupal has a reader so far (the session row, by its id). A plan with no known user is never
	 * stored, since a block on that user could not end it. A plan stops halfway to the session's expiry,
	 * so a live render happens while there is still a session to refresh.
	 */
	private async sessionOf(
		witness: string,
		now: number
	): Promise<{ user: string; expires: number } | undefined> {
		const cms = cmsOf(this.env as SiteWorkerEnv);
		if (cms === 'wordpress') return wordpressSession(this, witness, now);
		if (cms === 'joomla') return joomlaSession(this, witness, now);
		const value = sessionCookieValue(witness);
		if (value === undefined || value === '') return undefined;
		const id = await drupalSessionRowId(value);
		let row: Record<string, unknown> | undefined;
		try {
			row = this.ctx.storage.sql
				.exec('SELECT uid, timestamp FROM sessions WHERE sid = ?', id)
				.toArray()[0];
		} catch {
			return undefined;
		}
		const uid = Number(row?.['uid'] ?? 0);
		if (!(uid > 0)) return undefined;
		const ends = (Number(row?.['timestamp'] ?? 0) + SESSION_DEFAULT_MAX_AGE_S) * 1000;
		return { user: String(uid), expires: now + (ends - now) / 2 };
	}

	private finish(
		job: QueuedJob,
		outcome: 'stored' | 'refused' | 'error',
		reason: string | null,
		bytes: { raw: number; stored: number } | null,
		now: number,
		started?: number,
		rows0?: number
	): void {
		this.ctx.storage.sql.exec(
			`UPDATE cfw_pr_job SET state = 'done', at = ?, outcome = ?, reason = ?, renders = ?,
			 wall_ms = ?, rows = ?, raw = ?, stored = ? WHERE session = ? AND path = ?`,
			now,
			outcome,
			reason,
			started === undefined ? 0 : PRERENDER_BUDGET.rendersPerJob,
			started === undefined ? 0 : Date.now() - started,
			rows0 === undefined ? 0 : (this.rowsWritten ?? 0) - rows0,
			bytes?.raw ?? 0,
			bytes?.stored ?? 0,
			job.session,
			job.path
		);
		// a query string can carry a token, so only the path is logged; a deployed run reads this
		console.log(
			`prerender-job ${JSON.stringify({
				path: job.path.split('?')[0],
				outcome,
				reason: reason?.replace(/[?][^ ]*/g, '') ?? null,
				rows: rows0 === undefined ? 0 : (this.rowsWritten ?? 0) - rows0,
				raw: bytes?.raw ?? 0,
				stored: bytes?.stored ?? 0,
				heap: this.renderPeakBytes ?? this.heapNow()
			})}`
		);
		this.renderPeakBytes = undefined;
	}

	/** queues the same-origin links of a clean page one level down, within the session's page cap */
	private enqueueLinks(
		job: QueuedJob,
		reply: PrerenderReply | undefined,
		headers: [string, string][],
		now: number
	): void {
		if (reply === undefined || reply.status !== 200 || reply.refused.length > 0) return;
		if (remembered.has(job.path) || job.depth >= PRERENDER_BUDGET.maxDepth) return;
		const sql = this.ctx.storage.sql;
		const count = Number(
			sql
				.exec('SELECT COUNT(*) AS n FROM cfw_pr_job WHERE session = ?', job.session)
				.toArray()[0]?.['n'] ?? 0
		);
		const room = Math.min(PRERENDER_BUDGET.maxPerPage, QUEUE_PER_SESSION - count);
		const links = splitSameOriginAnchors(headers)(reply, {
			path: job.path,
			reason: 'link',
			priority: 0,
			depth: job.depth
		});
		for (const link of links
			.filter((l) => !remembered.has(l.path))
			.slice(0, Math.max(0, room))) {
			sql.exec(
				`INSERT OR IGNORE INTO cfw_pr_job (session, path, state, depth, at, visitor_tags)
				 VALUES (?, ?, 'queued', ?, ?, NULL)`,
				job.session,
				link.path,
				link.depth,
				now
			);
		}
	}
}

const QUEUE_VIEW = `SELECT path, depth, state, outcome, reason, renders, wall_ms AS wallMs, rows,
	raw, stored FROM cfw_pr_job ORDER BY at`;

const QUEUED_NEXT = `SELECT j.session, j.path, j.depth, j.visitor_tags, s.site, s.witness, s.origin, s.host
	FROM cfw_pr_job j JOIN cfw_pr_session s ON s.session = j.session
	WHERE j.state = 'queued' ORDER BY j.depth, j.at LIMIT 1`;

function isEnqueue(value: unknown): value is EnqueueRequest {
	const v = value as Record<string, unknown> | null;
	return (
		typeof v === 'object' &&
		v !== null &&
		['site', 'path', 'witness', 'origin', 'host', 'ownTags'].every(
			(k) => typeof v[k] === 'string'
		) &&
		(v['path'] as string).startsWith('/') &&
		!(v['path'] as string).startsWith('//')
	);
}

function isRequeue(value: unknown): value is RequeueRequest {
	const pairs = (value as { pairs?: unknown } | null)?.pairs;
	return (
		Array.isArray(pairs) &&
		pairs.every((p) => {
			const { session, path } = (p ?? {}) as Record<string, unknown>;
			return typeof session === 'string' && typeof path === 'string' && path.startsWith('/');
		})
	);
}

/** the renderer for this object's CMS; undefined for a CMS without one */
export function laneRenderer(lane: SitePhpDurableObject, origin: string): Renderer | undefined {
	const cms = cmsOf(lane.env as SiteWorkerEnv);
	if (cms === 'wordpress') return wordpressRenderer(lane, origin);
	if (cms === 'joomla') return joomlaRenderer(lane, origin);
	if (cms !== 'drupal') return undefined;
	return heldRenderer({
		binary: () =>
			(lane as unknown as { php?: { binary?: Record<string, unknown> } }).php?.binary,
		serve: async (job, headers) => {
			const cookie = headers.find(([name]) => name.toLowerCase() === 'cookie')?.[1] ?? '';
			const reply = (await lane.runJson(
				renderPage(job.path, [], false, {
					method: 'GET',
					body: '',
					contentType: '',
					cookie,
					origin
				})
			)) as Record<string, unknown>;
			return {
				status: Number(reply['status'] ?? 0),
				headers: headersOf(reply),
				body: String(reply['html'] ?? '')
			};
		}
	});
}

/** the core over the held renderer for this object's CMS; undefined for a CMS without a renderer */
export const laneRunner: LaneRunner = async (lane, request, known) => {
	const cms = cmsOf(lane.env as SiteWorkerEnv);
	if (cms !== 'drupal' && cms !== 'wordpress' && cms !== 'joomla') return undefined;
	await lane.ensurePhp();
	const renderer = laneRenderer(lane, request.origin);
	if (renderer === undefined) return undefined;
	return runPrerender({
		renderer,
		seeds: request.jobs,
		headers: request.headers,
		budget: PRERENDER_BUDGET,
		known
	});
};

/**
 * Whether two renders of one queued page make a plan the plan tier may serve, and the session's tokens.
 *
 * `visitorTags` is the visitor's own cache tag header, or undefined when no visit was checked against it.
 * The proofs are the ones {@link noteEdgeRender} runs, plus the cookie and the tag checks.
 */
export function judgeRenders(
	replies: PrerenderReply[],
	path: string,
	witness: string,
	visitorTags?: string
):
	| { ok: true; plan: RenderPlan; tokens: KeptPlan['tokens']; tags: string[] }
	| { ok: false; reason: string } {
	const [a, b] = replies;
	if (replies.length !== 2 || a === undefined || b === undefined) {
		return { ok: false, reason: 'two renders are needed' };
	}
	for (const reply of [a, b]) {
		if (reply.status !== 200) return { ok: false, reason: `status ${reply.status}` };
		const tried = reply.refused[0];
		if (tried !== undefined) {
			return {
				ok: false,
				reason: `a render tried an effect: ${tried.kind} ${tried.detail.slice(0, 140)}`
			};
		}
		if ((reply.dropped ?? []).length > 0 && path.includes('?')) {
			return { ok: false, reason: 'a state write on a query path' };
		}
		const type = headerOf(reply.headers, 'content-type') ?? '';
		if (!type.toLowerCase().startsWith('text/html')) return { ok: false, reason: 'not html' };
		const jar = reply.headers
			.filter(([k]) => k.toLowerCase() === 'set-cookie')
			.map(([, v]) => v);
		if (rotatesSession(witness, jar))
			return { ok: false, reason: 'the render rotated the session' };
	}
	const tagsA = headerOf(a.headers, 'x-cfw-page-tags') ?? '';
	const tagsB = headerOf(b.headers, 'x-cfw-page-tags') ?? '';
	// the visitor's answer and a render can list the same tags in different orders
	// a visitor's answer can carry no tags (a render that also wrote), which leaves nothing to compare
	if (visitorTags !== undefined && visitorTags !== '') {
		const theirs = [...(pageTagsOf(visitorTags) ?? [])];
		// a lane render can carry more (placeholders the visitor's headers were sent before), and an
		// extra tag only ends a plan sooner; a missing one means the lane rendered something else
		const missing = [tagsA, tagsB].map((header) => {
			const held = new Set(pageTagsOf(header) ?? []);
			return theirs.filter((tag) => !held.has(tag)).sort();
		});
		if (missing[0]!.length > 0 && missing[1]!.length > 0) {
			return {
				ok: false,
				reason: `cache tags the visitor had and the render lacks: ${missing[1]!.join(' ')}`
			};
		}
	}
	// two renders of one page can carry different tags, so a save of any of them ends the plan; with
	// a render that carried none the plan has none, and any save ends it
	const [listA, listB] = [pageTagsOf(tagsA), pageTagsOf(tagsB)];
	const tags = listA && listB ? [...new Set([...listA, ...listB])].sort() : [];
	const headersA = moduleHeadersOf(new Headers(a.headers));
	const headersB = moduleHeadersOf(new Headers(b.headers));
	if (!sameRecord(headersA, headersB)) return { ok: false, reason: 'module headers differ' };
	const plan = compilePlan(a.body, b.body, path);
	if (Object.keys(headersA).length > 0) plan.headers = headersA;
	if (unservableSlots(plan).length > 0) return { ok: false, reason: 'a slot has no generator' };
	if (!planExplainsBoth(plan, a.body, b.body)) {
		return { ok: false, reason: 'the plan does not reproduce both renders' };
	}
	if (!generatorAgrees(plan)) return { ok: false, reason: 'generated values disagree' };
	const tokens = agreedTokens(a.body, b.body);
	if (fillSlots(plan, tokens) === undefined) {
		return { ok: false, reason: 'the session has no token for a slot' };
	}
	return { ok: true, plan, tokens, tags };
}

/** the csrf and session slot values both renders show; a value they disagree on is left out */
function agreedTokens(a: string, b: string): KeptPlan['tokens'] {
	const tokens: KeptPlan['tokens'] = {};
	const csrf = sessionCsrf(a);
	if (csrf !== undefined && csrf === sessionCsrf(b)) tokens.csrf = csrf;
	const sa = sessionTokensOf(a);
	const sb = sessionTokensOf(b);
	const session: Record<string, string> = {};
	for (const [ctx, value] of Object.entries(sa)) if (sb[ctx] === value) session[ctx] = value;
	if (Object.keys(session).length > 0) tokens.session = session;
	return tokens;
}

function sameRecord(a: Record<string, string>, b: Record<string, string>): boolean {
	const names = Object.keys(a);
	return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

/** parses a crawl request, or undefined when it names no usable page, header or origin */
export function parsePrerenderRequest(value: unknown): PrerenderRequest | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const { jobs, headers, origin } = value as Record<string, unknown>;
	if (!Array.isArray(jobs) || !Array.isArray(headers)) return undefined;
	if (typeof origin !== 'string' || !/^https?:\/\/[^/]+$/.test(origin)) return undefined;
	if (!jobs.every(isJob)) return undefined;
	if (!headers.every(isHeader)) return undefined;
	return { jobs, headers, origin };
}

function isJob(value: unknown): value is PrerenderJob {
	if (typeof value !== 'object' || value === null) return false;
	const job = value as PrerenderJob;
	return (
		typeof job.path === 'string' &&
		job.path.startsWith('/') &&
		!job.path.startsWith('//') &&
		REASONS.includes(job.reason) &&
		Number.isInteger(job.priority) &&
		Number.isInteger(job.depth)
	);
}

function isHeader(value: unknown): value is [string, string] {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		typeof value[0] === 'string' &&
		typeof value[1] === 'string'
	);
}

/** the lane's answer to a crawl request: the core's result as JSON, 501 with no renderer, 500 when the render throws */
export async function prerenderAction(
	lane: SitePhpDurableObject,
	request: Request,
	run: LaneRunner = laneRunner
): Promise<Response> {
	if (request.method !== 'POST') {
		return Response.json({ error: 'prerender is a POST' }, { status: 405 });
	}
	let parsed: PrerenderRequest | undefined;
	try {
		parsed = parsePrerenderRequest(await request.json());
	} catch {
		parsed = undefined;
	}
	if (parsed === undefined) {
		return Response.json({ error: 'prerender needs jobs and headers' }, { status: 400 });
	}
	let result: PrerenderResult | undefined;
	try {
		result = await run(lane, parsed, [...remembered]);
	} catch (e) {
		return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
	}
	if (result === undefined) {
		return Response.json({ error: 'no prerender renderer for this lane' }, { status: 501 });
	}
	for (const path of result.actions) remember(path);
	return Response.json(result);
}

function remember(path: string): void {
	remembered.delete(path);
	remembered.add(path);
	if (remembered.size <= REMEMBER_LIMIT) return;
	const oldest = remembered.values().next().value;
	if (oldest !== undefined) remembered.delete(oldest);
}

/**
 * Queues the page a signed-in visitor just saw on the lane, behind `defer` so the response does not wait.
 *
 * `witness` is the visitor's plan cookie, which the lane renders with. A sign-in is not queued from here,
 * because its Set-Cookie jar is not the header the browser sends on the next request.
 */
export function linkCrawl(
	f: Pick<FrontContext, 'env' | 'site' | 'path' | 'defer' | 'url'>,
	witness: string,
	res: Response,
	generation: number | undefined
): void {
	const { env, site, path, defer, url } = f;
	const roles = res.headers.get(ROLES_HEADER) ?? '';
	if (!prerenderOn(env) || witness === '' || roles === '' || generation === undefined) return;
	const ns = env.PRERENDER_LANES;
	if (ns === undefined) return;
	const request: EnqueueRequest = {
		site,
		path,
		witness,
		origin: url.origin,
		host: url.host,
		ownTags: res.headers.get('x-cfw-page-tags') ?? ''
	};
	defer(
		enqueueRender(ns, site, request).catch((e: unknown) => {
			console.error(`prerender: ${site}: ${String((e as Error)?.message ?? e)}`);
		})
	);
}

/** asks the site's lane to render a page for this session; the lane dedupes and does the work in its alarm */
async function enqueueRender(
	ns: DurableObjectNamespace,
	site: string,
	request: EnqueueRequest
): Promise<void> {
	const res = await ns
		.get(ns.idFromName(replicaName(site, 1)))
		.fetch('https://do.local/__prerender-enqueue', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(request)
		});
	if (!res.ok) console.warn(`prerender: ${site}: enqueue answered ${res.status}`);
}

function headerOf(headers: [string, string][], name: string): string | undefined {
	const wanted = name.toLowerCase();
	return headers.find(([key]) => key.toLowerCase() === wanted)?.[1];
}
