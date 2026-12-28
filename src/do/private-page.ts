import { recordEncounter } from '../ops/cold/encounter';
import { rotatesSession } from '../ops/edge/plan';
import { readTagList, tagChecksum } from '../ops/fragment-index';
import { ROLES_HEADER, sessionCookieValue } from '../ops/meters/auth-budget';
import { drupalSessionRowId } from '../ops/replica/policy';
import { replicaName, writeFenceFrom } from '../ops/replica/routing';
import { storeKeyFor } from '../ops/store-rule';
import type { SitePhpDurableObject } from '../site-do';
import { bypassesEdge } from '../site/edge/cache';
import { cmsOf } from '../util/cms';
import { bytesToHex } from '../util/hex';
import { firstRow } from '../util/sql';
import { pageTagList, passThroughHeaders } from './helpers';
import { CFW_HEADER_VERSION } from './limits';
import type { Row } from './types';

/** age past which a kept page is answered while one background render replaces it, in ms */
export const PRIVATE_PAGE_TTL_MS = 300_000;

/** age past which a kept page is never answered, whatever its tags say, in ms */
export const PRIVATE_STALE_MAX_MS = 600_000;

/** pages held for the whole site; the oldest go first */
export const PRIVATE_PAGE_LIMIT = 64;

/** how long a lane may take to answer a refresh before the primary renders it, in ms */
export const LANE_REFRESH_TIMEOUT_MS = 5_000;

/** a larger page is rendered every time */
const PRIVATE_PAGE_MAX_CHARS = 1_000_000;

// pages that move without a tag, or act when viewed
const NEVER_REPLAYED = /^\/(user\/(logout|reset)|batch|cron|update\.php)(\/|\?|$)|[?&]token=/;

// posts Drupal fires while a page loads; they change nothing a page shows
const READ_POSTS = /^\/(contextual\/render|history\/|quickedit\/metadata|editor\/metadata)/;

/**
 * A signed-in session as the database holds it; `mark` moves when its stored data does, and
 * `generation` is what the database had sealed when it was read.
 */
export type SessionState = { sid: string; uid: number; mark: string; generation: number };

/** what a render has to hand over for its page to be replayed to the same session */
export type PrivatePage = {
	status: number;
	contentType: string;
	html: unknown;
	setCookie: readonly string[];
	tags?: readonly string[];
	roles?: readonly string[];
	passHeaders?: Record<string, string>;
};

/** whether a path may ever be replayed */
export function replayablePath(path: string): boolean {
	return !NEVER_REPLAYED.test(path);
}

/** whether a POST may have changed what a page shows */
export function changesPages(path: string): boolean {
	return !READ_POSTS.test(path);
}

/**
 * The live session behind a cookie, read from SQL with no PHP; undefined when it has ended, its
 * account is blocked, or the site has no session table.
 */
export async function sessionState(
	site: SitePhpDurableObject,
	cookie: string | null | undefined
): Promise<SessionState | undefined> {
	const value = sessionCookieValue(cookie);
	if (!value || !site.hasTable('sessions') || !site.hasTable('users_field_data'))
		return undefined;
	const sid = await drupalSessionRowId(value);
	const row = firstRow(
		site.sql.exec<Row<{ uid: number; session: unknown }>>(
			'SELECT s.uid AS uid, s.session AS session FROM sessions s ' +
				'JOIN users_field_data u ON u.uid = s.uid ' +
				'WHERE s.sid = ? AND s.uid > 0 AND u.status = 1',
			sid
		)
	);
	if (!row) return undefined;
	const raw = row.session;
	const bytes =
		typeof raw === 'string'
			? new TextEncoder().encode(raw)
			: new Uint8Array(raw as ArrayBuffer);
	const mark = bytesToHex(await crypto.subtle.digest('SHA-256', bytes));
	return { sid, uid: Number(row.uid), mark, generation: site.copyableGeneration() };
}

/**
 * The tags whose change renders a kept page again whatever it shows: the account, the config of its
 * roles, and the extensions and theme that decide what a page is.
 */
function hardTags(uid: number, page: PrivatePage): string[] {
	return [
		`user:${uid}`,
		...(page.roles ?? []).map((role) => `config:user.role.${role}`),
		'config:core.extension',
		'config:system.theme'
	];
}

/**
 * Keeps one render for the session it was made for.
 *
 * `before` is the session as the render started: a page that consumed or queued a message changes
 * the session's data and is not kept. `once` marks a page that is served a single time whatever it
 * consumed, for a redirect rendered ahead of the request that follows it.
 */
export async function storePrivatePage(
	site: SitePhpDurableObject,
	request: { cookie: string; path: string },
	before: SessionState | undefined,
	page: PrivatePage,
	once = false
): Promise<boolean> {
	const html = page.html;
	if (
		before === undefined ||
		page.status !== 200 ||
		typeof html !== 'string' ||
		html.length > PRIVATE_PAGE_MAX_CHARS ||
		!page.contentType.toLowerCase().includes('text/html') ||
		(page.tags?.length ?? 0) === 0 ||
		!replayablePath(request.path) ||
		rotatesSession(request.cookie, page.setCookie)
	) {
		return false;
	}
	const after = await sessionState(site, request.cookie);
	if (after === undefined || after.uid !== before.uid) return false;
	if (!once && after.mark !== before.mark) return false;
	const hard = hardTags(after.uid, page);
	const soft = (page.tags ?? []).filter((tag) => !hard.includes(tag));
	site.sql.exec(
		`INSERT INTO cfw_private_page
		   (sid, path, mark, checksum, tags, hard_checksum, hard_tags, roles, headers,
		    content_type, html, rendered_at, once, generation)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(sid, path) DO UPDATE SET
		   generation = excluded.generation,
		   mark = excluded.mark, checksum = excluded.checksum, tags = excluded.tags,
		   hard_checksum = excluded.hard_checksum, hard_tags = excluded.hard_tags,
		   roles = excluded.roles, headers = excluded.headers,
		   content_type = excluded.content_type, html = excluded.html,
		   rendered_at = excluded.rendered_at, once = excluded.once`,
		after.sid,
		request.path,
		after.mark,
		tagChecksum(site.sql, soft),
		pageTagList(soft),
		tagChecksum(site.sql, hard),
		pageTagList(hard),
		(page.roles ?? []).join(','),
		JSON.stringify(page.passHeaders ?? {}),
		page.contentType,
		html,
		site.nowMs(),
		once ? 1 : 0,
		before.generation
	);
	site.sql.exec(
		'DELETE FROM cfw_private_page WHERE rendered_at < ? OR (sid, path) IN (' +
			'SELECT sid, path FROM cfw_private_page ORDER BY rendered_at DESC LIMIT -1 OFFSET ?)',
		site.nowMs() - PRIVATE_STALE_MAX_MS,
		PRIVATE_PAGE_LIMIT
	);
	return true;
}

/**
 * The kept page for this session and path, or undefined when a tag it rests on, the session, the
 * account or the age says it must render. `refresh` is set when only the soft tags or the TTL have
 * moved: the stored page is still answered, and the caller starts one re-render behind it.
 */
export async function readPrivatePage(
	site: SitePhpDurableObject,
	cookie: string,
	path: string
): Promise<
	| {
			html: string;
			contentType: string;
			roles: string;
			headers: Record<string, string>;
			refresh: boolean;
			/** the row answered from, so a refresh that cannot replace it can remove it */
			kept: { sid: string; renderedAt: number };
	  }
	| undefined
> {
	if (!replayablePath(path)) return undefined;
	const session = await sessionState(site, cookie);
	if (!session) return undefined;
	const row = firstRow(
		site.sql.exec<
			Row<{
				mark: string;
				checksum: number;
				tags: string;
				hard_checksum: number;
				hard_tags: string;
				roles: string;
				headers: string;
				content_type: string;
				html: string;
				rendered_at: number;
				once: number;
				generation: number;
			}>
		>(
			'SELECT mark, checksum, tags, hard_checksum, hard_tags, roles, headers, content_type, ' +
				'html, rendered_at, once, generation FROM cfw_private_page WHERE sid = ? AND path = ?',
			session.sid,
			path
		)
	);
	if (!row) return undefined;
	const age = site.nowMs() - Number(row.rendered_at);
	const hard = readTagList(row.hard_tags);
	// this session's own write, which may have run on a lane and so never dropped these rows
	const wrote = writeFenceFrom(cookie);
	const hardFresh =
		(wrote === undefined || wrote <= Number(row.generation)) &&
		age < PRIVATE_STALE_MAX_MS &&
		String(row.mark) === session.mark &&
		hard !== null &&
		tagChecksum(site.sql, hard) === Number(row.hard_checksum);
	const once = Number(row.once) === 1;
	if (!hardFresh || once) {
		site.sql.exec('DELETE FROM cfw_private_page WHERE sid = ? AND path = ?', session.sid, path);
	}
	if (!hardFresh) return undefined;
	const soft = readTagList(row.tags);
	const softFresh =
		age < PRIVATE_PAGE_TTL_MS &&
		soft !== null &&
		tagChecksum(site.sql, soft) === Number(row.checksum);
	return {
		html: String(row.html),
		contentType: String(row.content_type),
		roles: String(row.roles),
		headers: JSON.parse(String(row.headers)) as Record<string, string>,
		refresh: !once && !softFresh,
		kept: { sid: session.sid, renderedAt: Number(row.rendered_at) }
	};
}

// renders started for a redirect, so the request that follows it waits instead of rendering again
const rendering = new WeakMap<SitePhpDurableObject, Map<string, Promise<unknown>>>();
// renders started to replace a kept page; no request waits on one of these
const refreshing = new WeakMap<SitePhpDurableObject, Map<string, Promise<unknown>>>();
const aheads = new WeakSet<Request>();
// a render made to replace a kept page: stored as any render is, and never answered from a kept page
const refreshes = new WeakSet<Request>();

/** whether this request is one {@link renderAhead} made, whose page is kept for one serving */
export function isRenderAhead(request: Request): boolean {
	return aheads.has(request);
}

const renderKey = (cookie: string, path: string) => `${sessionCookieValue(cookie)}\n${path}`;

/** the render of `path` for the session `source` carries, with its cookie and no request body */
function renderRequestFor(source: Request, path: string): Request {
	const url = new URL(source.url);
	url.searchParams.set('path', path);
	const headers = new Headers(source.headers);
	for (const name of ['content-type', 'content-length', 'cache-control', 'x-cfw-attempt']) {
		headers.delete(name);
	}
	headers.set('accept', 'text/html');
	return new Request(url, { headers });
}

function heldFor(
	table: WeakMap<SitePhpDurableObject, Map<string, Promise<unknown>>>,
	site: SitePhpDurableObject
): Map<string, Promise<unknown>> {
	let held = table.get(site);
	if (!held) table.set(site, (held = new Map()));
	return held;
}

/** resolves to the work's value, or undefined once `ms` passes or the work fails */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(undefined), ms);
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				clearTimeout(timer);
				resolve(undefined);
			}
		);
	});
}

/** lanes busy with a background render, the waiting jobs and the peak, per primary object */
type LaneLedger = {
	busy: Set<number>;
	waiting: { excluded: ReadonlySet<number>; grant: (lane: number) => void }[];
	peak: number;
	served: Set<number>;
};
const laneLedgers = new WeakMap<SitePhpDurableObject, LaneLedger>();

function ledgerOf(site: SitePhpDurableObject): LaneLedger {
	let ledger = laneLedgers.get(site);
	if (!ledger)
		laneLedgers.set(
			site,
			(ledger = { busy: new Set(), waiting: [], peak: 0, served: new Set() })
		);
	return ledger;
}

/** which lanes a background render has used so far, and the most in flight at once; for tests */
export function laneRefreshes(site: SitePhpDurableObject): { peak: number; lanes: number[] } {
	const ledger = ledgerOf(site);
	return { peak: ledger.peak, lanes: [...ledger.served].sort((a, b) => a - b) };
}

/** the lane count this primary may dispatch to, 0 when it has none or is itself a lane */
function dispatchLanes(site: SitePhpDurableObject): number {
	return site.isPoolLane() ? 0 : site.lanesProvisioned();
}

/** a free lane not in `excluded`, or undefined when every such lane is taken or none is provisioned */
function freeLane(site: SitePhpDurableObject, excluded: ReadonlySet<number>): number | undefined {
	const ledger = ledgerOf(site);
	const lanes = dispatchLanes(site);
	for (let lane = 1; lane <= lanes; lane++) {
		if (!ledger.busy.has(lane) && !excluded.has(lane)) return lane;
	}
	return undefined;
}

/**
 * Waits for a free lane for one job. Resolves undefined when no lane is left that the job has not
 * already been refused by, so the caller renders on the primary.
 */
function takeLane(
	site: SitePhpDurableObject,
	excluded: ReadonlySet<number>
): Promise<number | undefined> {
	const ledger = ledgerOf(site);
	const free = freeLane(site, excluded);
	if (free !== undefined) {
		ledger.busy.add(free);
		ledger.peak = Math.max(ledger.peak, ledger.busy.size);
		return Promise.resolve(free);
	}
	const usable = Array.from({ length: dispatchLanes(site) }, (_, i) => i + 1).some(
		(lane) => !excluded.has(lane)
	);
	if (!usable) return Promise.resolve(undefined);
	return new Promise((grant) => {
		ledger.waiting.push({ excluded, grant: (lane) => grant(lane) });
	});
}

/** frees a lane and hands it to the first waiting job it can serve */
function releaseLane(site: SitePhpDurableObject, lane: number): void {
	const ledger = ledgerOf(site);
	ledger.busy.delete(lane);
	const next = ledger.waiting.findIndex((job) => !job.excluded.has(lane));
	if (next === -1) return;
	const [job] = ledger.waiting.splice(next, 1);
	ledger.busy.add(lane);
	ledger.peak = Math.max(ledger.peak, ledger.busy.size);
	job!.grant(lane);
}

/**
 * Renders `request` on one lane and keeps the page here, so the primary's thread is not the one that
 * renders it. False when that lane did not answer a fresh render of this session's page.
 */
async function renderOnLane(
	site: SitePhpDurableObject,
	request: Request,
	lane: number,
	before: SessionState
): Promise<boolean> {
	const name = site.ctx.id.name;
	if (name === undefined) return false;
	const cookie = request.headers.get('cookie') ?? '';
	const path = new URL(request.url).searchParams.get('path') ?? '/';
	const headers = new Headers(request.headers);
	headers.set('x-cfw-require-generation', String(site.copyableGeneration()));
	const ns = site.env.SITE;
	if (ns === undefined) return false;
	const target = ns.get(ns.idFromName(replicaName(name, lane)));
	const res = await within(
		target.fetch(new Request(request.url, { headers })),
		LANE_REFRESH_TIMEOUT_MS
	);
	if (res === undefined) return false;
	// `private, no-store` is the page branch of serve(); the others may be shared and are not kept
	const fresh =
		res.status === 200 &&
		res.headers.get('x-cfw-cache') === 'RENDER' &&
		res.headers.get('cache-control') === 'private, no-store';
	if (!fresh) {
		// a lane behind the required generation answers 503 STALE; it is told to pull the log
		if (res.headers.get('x-cfw-cache') === 'STALE') {
			const pull = target.fetch(new Request('https://do.local/__replica?action=catchup'));
			site.ctx.waitUntil(pull.catch(() => undefined));
		}
		await res.body?.cancel();
		return false;
	}
	await storePrivatePage(
		site,
		{ cookie, path },
		before,
		{
			status: res.status,
			contentType: res.headers.get('content-type') ?? '',
			html: await res.text(),
			setCookie: res.headers.getSetCookie(),
			tags: tagsHeader(res.headers.get('x-cfw-page-tags')),
			roles: (res.headers.get(ROLES_HEADER) ?? '').split(',').filter((r) => r !== ''),
			passHeaders: passThroughHeaders(Object.fromEntries(res.headers))
		},
		isRenderAhead(request)
	);
	return true;
}

/** the tag list a render sent in `x-cfw-page-tags`, or undefined when absent or unreadable */
function tagsHeader(raw: string | null): string[] | undefined {
	if (raw === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.map(String) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Renders `request` on the first free lane that answers it, queueing behind busy lanes; a lane that
 * refuses or times out is left out for this job alone. With no lane left, this primary renders it.
 */
async function renderFresh(site: SitePhpDurableObject, request: Request): Promise<void> {
	const cookie = request.headers.get('cookie') ?? '';
	const before = dispatchLanes(site) > 0 ? await sessionState(site, cookie) : undefined;
	if (before !== undefined) {
		// a write whose record is not sealed yet would be missed by the fence, so seal before asking
		await site.sealGeneration();
		const excluded = new Set<number>();
		for (;;) {
			const lane = await takeLane(site, excluded);
			if (lane === undefined) break;
			let answered = false;
			try {
				answered = await renderOnLane(site, request, lane, before);
			} finally {
				releaseLane(site, lane);
			}
			if (answered) {
				ledgerOf(site).served.add(lane);
				return;
			}
			excluded.add(lane);
		}
	}
	await (await site.fetch(request)).arrayBuffer();
}

/** one render behind `waitUntil`, after a moment for the reply to leave; one per key in `held` */
function renderBehind(
	site: SitePhpDurableObject,
	held: Map<string, Promise<unknown>>,
	key: string,
	request: Request,
	after?: () => void
): void {
	// PHP holds the thread once it starts, so the reply is given a moment to leave first
	const work = new Promise((resolve) => setTimeout(resolve, 10))
		.then(() => renderFresh(site, request))
		.catch(() => undefined)
		.then(after)
		.finally(() => held.delete(key));
	held.set(key, work);
	site.ctx.waitUntil(work);
}

/**
 * Renders a form's redirect target behind `waitUntil`, while the browser is still receiving the
 * redirect. The write itself has already run and its reply is not held.
 */
export function renderAhead(
	site: SitePhpDurableObject,
	submitted: Request,
	location: string
): void {
	const origin = site.canonicalOrigin(new URL(submitted.url).origin);
	const target = new URL(location, origin);
	if (target.host !== new URL(origin).host || site.env.PRIVATE_REPLAY === '0') return;
	const path = storeKeyFor('drupal', target.pathname + target.search);
	if (!replayablePath(path)) return;
	const request = renderRequestFor(submitted, path);
	aheads.add(request);
	renderBehind(
		site,
		heldFor(rendering, site),
		renderKey(request.headers.get('cookie') ?? '', path),
		request
	);
}

/** re-renders a kept page for its session behind `waitUntil`; one per session and path at a time */
function refreshPrivatePage(
	site: SitePhpDurableObject,
	request: Request,
	path: string,
	kept: { sid: string; renderedAt: number }
): void {
	const held = heldFor(refreshing, site);
	const key = renderKey(request.headers.get('cookie') ?? '', path);
	if (held.has(key)) return;
	const render = renderRequestFor(request, path);
	refreshes.add(render);
	// a refused or unstorable render leaves the old row, which must not be answered again
	renderBehind(site, held, key, render, () => {
		site.sql.exec(
			'DELETE FROM cfw_private_page WHERE sid = ? AND path = ? AND rendered_at = ?',
			kept.sid,
			path,
			kept.renderedAt
		);
	});
}

/**
 * Answers a signed-in navigation from the page this session was last shown, without PHP.
 *
 * A hard refresh (`Cache-Control: no-cache`) always renders. A page whose soft tags moved is
 * answered as it stands, and re-rendered behind the reply for the next view.
 */
export async function replayPrivatePage(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response | undefined> {
	const t0 = Date.now();
	const cookie = request.headers.get('cookie') ?? '';
	const path = url.searchParams.get('path') ?? '/';
	if (aheads.has(request) || refreshes.has(request)) return undefined;
	await rendering.get(site)?.get(renderKey(cookie, path));
	if (
		cmsOf(site.env) !== 'drupal' ||
		cookie === '' ||
		bypassesEdge(request) ||
		!(request.headers.get('accept') ?? '').includes('text/html') ||
		site.isReplica() ||
		site.env.PRIVATE_REPLAY === '0' ||
		!site.hasTable('cfw_private_page') ||
		bannedAddress(site, request.headers.get('cf-connecting-ip'))
	) {
		return undefined;
	}
	const page = await readPrivatePage(site, cookie, path);
	if (!page) return undefined;
	if (page.refresh) refreshPrivatePage(site, request, path, page.kept);
	const now = site.nowMs();
	site.lastAuthenticatedAt = now;
	site.lastVisitorAt = now;
	site.serveRequestsPending = (site.serveRequestsPending ?? 0) + 1;
	site.encounters = recordEncounter(site.encounters, 'no-php');
	return new Response(page.html, {
		status: 200,
		headers: {
			...page.headers,
			'content-type': page.contentType,
			'cache-control': 'private, no-store',
			'x-cfw-cache': 'PRIVATE',
			'x-cfw-generation': String(site.generation()),
			'x-cfw-serve-ms': String(Date.now() - t0),
			'x-cfw-v': CFW_HEADER_VERSION,
			...(page.roles === '' ? {} : { [ROLES_HEADER]: page.roles })
		}
	});
}

/** core ban runs inside PHP, so a replay has to ask its table itself */
function bannedAddress(site: SitePhpDurableObject, address: string | null): boolean {
	if (!address || !site.hasTable('ban_ip')) return false;
	return (
		firstRow(site.sql.exec('SELECT 1 FROM ban_ip WHERE ip = ? LIMIT 1', address)) !== undefined
	);
}

/**
 * Forgets the kept pages of one session, or of every session when none is named; for a form
 * submission (its writer's pages) and for any change no tag describes (every page).
 */
export function dropPrivatePages(site: SitePhpDurableObject, sid?: string): void {
	if (!site.hasTable('cfw_private_page')) return;
	if (sid === undefined) site.sql.exec('DELETE FROM cfw_private_page');
	else site.sql.exec('DELETE FROM cfw_private_page WHERE sid = ?', sid);
}
