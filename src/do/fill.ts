import { putFile, readFile } from '../db/file-store';
import { drupalOp, renderPage, type RenderRequest } from '../drupal/php/site';
import { joomlaRender } from '../joomla/site-php';
import { substituteAggregates } from '../ops/aggregates';
import { crossingsSince, emptyCrossings, snapshotCrossings } from '../ops/crossings';
import { isIdempotent } from '../ops/deferred-post';
import { tagChecksum } from '../ops/fragment-index';
import {
	derivativeUri,
	type DeriveTransport,
	eagerDerivativesEnabled,
	laneTransport
} from '../ops/image/render-lane';
import { parseTransformPath } from '../ops/image/transform';
import { encodeModuleHeaders } from '../ops/module/headers';
import { queuePageMirror } from '../ops/page/mirror';
import { servingFor } from '../ops/store-rule';
import { recordArrival } from '../ops/thermal';
import type { SitePhpDurableObject } from '../site-do';
import { WINDOW_HEADER } from '../site/fill-window';
import { cmsOf } from '../util/cms';
import { errorMessage } from '../util/errors';
import { phpDouble } from '../util/php';
import { firstRow } from '../util/sql';
import { wordpressRender } from '../wordpress/site-php';
import { captureHotImage } from './boot/heap-image';
import { rerunPagedAfterRefusal } from './elastic';
import { GrowthRefused } from './growth/cap';
import {
	heavyRefusal,
	isHeavyRoute,
	learnedHeavy,
	learnRefusal,
	markedFlatRun,
	platformKilled,
	renderHeavyPaged
} from './heavy-routes';
import { pageTagList, passThroughHeaders, variesByRequest } from './helpers';
import { keelTrace } from './keel-trace';
import { httpDrainEnabled } from './levers';
import { FILL_BINS } from './limits';
import { renderJobEnabled, renderViaJob, retireRenderJob } from './render-job';
import {
	clearFlatRender,
	deadFlatRender,
	ledgerRefusal,
	markFlatRender,
	noteKilledRender,
	noteRouteRefused,
	pagedWorkLive,
	routeLedger
} from './route-ledger';
import { noteOneShotDemand } from './stats';
import { continuationOpen, elasticTrigger } from './stepper';
import type { FillOutcome, Payload, Row } from './types';

/**
 * Counts a failure against the queue head when the fill threw rather than reported.
 *
 * A throw skips `fillOne()`'s three-strikes rule and the alarm re-arms in 1 ms (a spin).
 *
 * @returns the attempts now recorded, or undefined when the queue was empty
 */
export function strikeFillHead(site: SitePhpDurableObject, error: string): number | undefined {
	site.ensureServeTables();
	const head = firstRow(
		site.sql.exec<Row<{ path: string; attempts: number }>>(
			'SELECT path, attempts FROM cfw_fill_queue ORDER BY priority, queued_at LIMIT 1'
		)
	);
	if (!head) return undefined;
	const attempts = Number(head.attempts ?? 0) + 1;
	if (attempts >= 3) {
		site.sql.exec('DELETE FROM cfw_fill_queue WHERE path = ?', String(head.path));
	} else {
		// behind the rest of the queue, so the retry renders another page first
		site.sql.exec(
			'UPDATE cfw_fill_queue SET attempts = ?, last_error = ?, queued_at = ? WHERE path = ?',
			attempts,
			error.slice(0, 400),
			site.nowMs(),
			String(head.path)
		);
	}
	return attempts;
}

/**
 * Fills one path: from the alarm chain, or inline for the visitor who missed.
 *
 * @param targetPath renders this instead of the FIFO queue head (the inline miss needs it)
 * @param bins passed to renderPage(); the default empties both, `['page']` reassembles
 * @param destruct false reproduces the pre-fix lifecycle; see renderPage()
 */
export async function fillOne(
	site: SitePhpDurableObject,
	targetPath?: string,
	bins: string[] = FILL_BINS,
	destruct: boolean | string = false,
	// the inbound method and body, so a form submission reaches Drupal as one (absent means GET)
	request: RenderRequest = {}
): Promise<FillOutcome> {
	site.ensureServeTables();
	// the queue waits while a cut install is open; the install's own invalidation requeues it after
	if (targetPath === undefined && continuationOpen(site)) return { filled: null, remaining: 0 };
	const startedAt = Date.now();
	// whether this fill also boots the interpreter (a boot-inclusive time must not become the warm
	// estimate)
	const bootedBeforeFill = site.php !== undefined;
	let path: string;
	let attempts: number;
	if (targetPath === undefined) {
		const next = firstRow(
			site.sql.exec<Row<{ path: string; attempts: number }>>(
				'SELECT path, attempts FROM cfw_fill_queue ORDER BY priority, queued_at LIMIT 1'
			)
		);
		if (!next) return { filled: null, remaining: 0 };
		path = String(next.path);
		attempts = Number(next.attempts ?? 0);
	} else {
		path = String(targetPath);
		attempts = Number(
			firstRow(
				site.sql.exec<Row<{ attempts: number }>>(
					'SELECT attempts FROM cfw_fill_queue WHERE path = ?',
					path
				)
			)?.attempts ?? 0
		);
	}
	// default here: the alarm chain has no request to read an origin from, and a `localhost` copy
	// would differ from an inline one
	const origin = request.origin ?? site.canonicalOrigin();
	// bracket the render so boot crossings are not charged to it
	const crossingsBefore = site.crossings ? snapshotCrossings(site.crossings) : emptyCrossings();
	site.deferredInRender = 0;
	// a render is the arrival a warm object would have saved 1,398 ms on
	site.arrivals = recordArrival(site.arrivals ?? [], { at: site.nowMs(), rendered: true });
	site.lastRenderAtMs = site.nowMs();
	// the counter survives a hibernation (the ring alone does not)
	site.rendersSinceFlush = (site.rendersSinceFlush ?? 0) + 1;
	site.countActivity('renders');
	const attempt = site.pendingAttempt;
	site.pendingAttempt = undefined;
	// before the render's first statement, so none of its writes can be durable without it
	if (attempt) site.markAttempt(attempt);
	// WordPress cannot run a second request in the interpreter it ran its first in (every function
	// and ABSPATH are declared once), so the interpreter goes after each one
	const cms = cmsOf(site.env);
	const oneShot = cms === 'wordpress' || cms === 'joomla';
	const fragment = (): string =>
		cms === 'joomla'
			? joomlaRender(path, { ...request, origin, roles: site.env.PRERENDER === '1' })
			: oneShot
				? wordpressRender(path, { ...request, origin, roles: site.env.PRERENDER === '1' })
				: renderPage(path, bins, destruct, { ...request, origin });
	const heapBefore = site.heapNow();
	const reusedBefore = site.heapsReused ?? 0;
	const render = () => site.runJsonMaybeParked(fragment());
	// a visitor's refused Drupal render becomes a stepped job when `KEEL_RENDER_JOB=1`
	// reads only: a write would run its first request's body, and the refresh page retries as a GET
	const readOnly = (request.method ?? 'GET') === 'GET' || request.method === 'HEAD';
	const viaJob =
		targetPath !== undefined && cms === 'drupal' && readOnly && renderJobEnabled(site.env);
	const visit = { path, origin, request };
	let result: Payload;
	// N7: a route that refused before goes straight to the paged job; N8: no flat boot while one is live
	// N8: a flat-render marker still set means the last flat render died before clearing it (a memory kill)
	const killed = viaJob ? deadFlatRender(site) : undefined;
	if (killed !== undefined) noteKilledRender(site, killed);
	const ledger = viaJob ? routeLedger(site, path) : undefined;
	// a site the platform has killed renders everything paged, alarm fills included
	const paged = platformKilled(site);
	const heavy =
		paged ||
		learnedHeavy(site, path, request.method) ||
		(targetPath !== undefined && isHeavyRoute(site.env, request.method ?? 'GET', path));
	const direct = heavy || (viaJob && (ledger !== undefined || pagedWorkLive(site)));
	if (killed !== undefined)
		keelTrace(site, direct ? 'flat-death-routed' : 'flat-death-retried', { path: killed });
	try {
		if (direct) throw heavy ? heavyRefusal(path) : ledgerRefusal(path, ledger);
		// durable before the PHP runs: the boot's mount fetch waits on the output gate for it
		if (viaJob) markFlatRender(site, path);
		try {
			result = await markedFlatRun(site, path, render);
		} finally {
			// a throw is not a kill, so the marker goes; only a death leaves it for the next instance
			if (viaJob) clearFlatRender(site);
		}
	} catch (e) {
		// an alarm fill's ledger starts with its alarm (alarmBody resets it), so it may re-run paged too
		if (!(e instanceof GrowthRefused)) {
			if (oneShot) site.resetPhp();
			throw e;
		}
		if (e.standIn) keelTrace(site, heavy ? 'heavy-stand-in' : 'ledger-stand-in', { path });
		// a stand-in refusal is not one the flat run made, so it teaches nothing
		if (!direct) learnRefusal(site, path, e, request.method);
		if (viaJob && !direct) noteRouteRefused(site, path, e);
		// a killed site answers in this request, not behind the render job's 503 refresh page
		result =
			viaJob && !paged
				? await renderViaJob(site, visit, fragment, e)
				: heavy
					? await renderHeavyPaged(
							site,
							path,
							render,
							paged ? render : undefined,
							fragment
						)
					: await rerunPagedAfterRefusal(
							site,
							e,
							elasticTrigger(site.env),
							render,
							path,
							false,
							fragment
						);
	}
	if (viaJob) await retireRenderJob(site, visit);
	if (oneShot) {
		noteOneShotDemand(site, path, request.method ?? 'GET', heapBefore, reusedBefore);
		site.resetPhp();
	}
	// the render met a URL the fetch cache lacked; drain and render once more (idempotent requests
	// only, a replayed POST changes the outcome)
	const deferred = site.deferredInRender ?? 0;
	if (deferred > 0 && isIdempotent(request.method ?? 'GET') && httpDrainEnabled(site.env)) {
		try {
			const drained = await site.drainHttpQueue(Math.min(deferred, 6));
			const landed = (drained?.drained ?? []).some(
				(d) => typeof d === 'object' && 'status' in d
			);
			if (landed) {
				site.deferredInRender = 0;
				site.countActivity('renders');
				try {
					result = await render();
				} finally {
					// a oneShot interpreter serves one request, so the re-render boots its own
					if (oneShot) site.resetPhp();
				}
				site.lastRedrive = {
					path,
					deferred,
					drained: drained?.drained?.length ?? 0,
					deferredAgain: site.deferredInRender ?? 0,
					at: site.nowMs(),
					seq: (site.lastRedrive?.seq ?? 0) + 1
				};
			}
		} catch {
			// a re-drive that fails leaves the first render's answer, which is what would have
			// been returned anyway
		}
	}
	if (site.crossings) {
		site.lastRenderCrossings = crossingsSince(crossingsBefore, site.crossings);
	}
	// the clock is frozen across synchronous PHP, so a 0 delta means unmeasurable, not free
	const observedMs = Date.now() - startedAt;
	// a non-zero delta can be I/O time alone (117 ms for a 1,398 ms cold fill); keep it as the warm
	// estimate only if PHP was already up
	if (observedMs > 0 && bootedBeforeFill) {
		site.lastRenderMs = observedMs;
	} else if (observedMs <= 0) {
		site.renderClockUnmeasurable = true;
	} else {
		// booted during this fill: the number is real wall time but measures the wrong thing
		site.renderClockUnmeasurable = true;
		site.lastBootInclusiveMs = observedMs;
	}

	// an installer redirect means the database is not ready; retry rather than store it
	// read before the aggregate substitution rewrites it, so the saving is measured
	const html0 = typeof result.html === 'string' ? result.html.length : 0;
	site.lastRenderBytes = html0;
	const installerRedirect = String(result.location ?? '').includes('/core/install.php');
	if (result.error || typeof result.html !== 'string' || installerRedirect) {
		const error = installerRedirect
			? 'the site is not installed yet; Drupal redirected to the installer'
			: String(result.error ?? 'render produced no html').slice(0, 400);
		// an exit() repeats on every retry and each one boots a fresh interpreter, so strike it out
		// at once; a live request still renders it
		const exited = result.exited === true;
		if (exited && !request.cookie && (request.method ?? 'GET').toUpperCase() === 'GET') {
			site.noteStorable(path, false, true, true);
		}
		// three strikes, then drop it, so one poisoned path cannot own the alarm
		if (exited || attempts + 1 >= 3) {
			site.sql.exec('DELETE FROM cfw_fill_queue WHERE path = ?', path);
		} else {
			site.sql.exec(
				'UPDATE cfw_fill_queue SET attempts = ?, last_error = ? WHERE path = ?',
				attempts + 1,
				error,
				path
			);
		}
		return {
			filled: null,
			failed: path,
			error,
			// where it threw and what PHP printed instead of its result; logged, never answered,
			// since both hold paths
			...(typeof result.at === 'string' ||
			(typeof result.raw === 'string' && result.raw !== '')
				? { raw: [result.at, result.raw].filter(Boolean).join(' ').slice(0, 600) }
				: {}),
			// an uninstalled site is not a render fault; the serve path answers 503, not 500
			...(installerRedirect ? { notReady: true } : {}),
			attempts: attempts + 1,
			remaining: site.queueDepth()
		};
	}

	// `cfw_page` is keyed by path alone: store no POST, cookie, set-cookie, 5xx or 3xx (no
	// `location` column)
	// `uid` is the render's own answer to who it was for; a cookie check alone missed uid 1
	const setCookie = Array.isArray(result.setCookie) ? (result.setCookie as string[]) : [];
	const status = Number(result.status ?? 200);
	const renderedFor = result.uid === null || result.uid === undefined ? 0 : Number(result.uid);
	const roles = Array.isArray(result.roles)
		? (result.roles as unknown[]).map((r) => String(r)).sort()
		: undefined;
	// an active session is a warming signal the anonymous rate estimate cannot see (uid from
	// Drupal, not the cookie)
	if (renderedFor > 0) site.lastAuthenticatedAt = site.nowMs();
	const pageTags = Array.isArray(result.cacheTags) ? result.cacheTags.map((t) => String(t)) : [];
	const storableStatus = status < 500 && !(status >= 300 && status < 400);
	// honour what Drupal asked for (`page_cache_kill_switch` and other opt-outs), a response that
	// says it varies by a header the page key does not carry, and a render that named no tag: a
	// scoped purge could never reach its row
	const serving = servingFor(cmsOf(site.env));
	// the CMS's own rule, twice: once on the response alone (a path-level fact, which marks the path
	// unstorable) and once with the request's cookie and headers (a request-level fact, which does not)
	const judge = (anonymous: boolean) =>
		serving.refuse(
			{
				method: anonymous ? 'GET' : (request.method ?? 'GET'),
				status,
				hasCookie: !anonymous && Boolean(request.cookie),
				hasAuthorization: !anonymous && Boolean(request.headers?.['authorization']),
				setsCookie: setCookie.length > 0,
				cacheControl: result.cacheControl == null ? null : String(result.cacheControl),
				html: typeof result.html === 'string' ? result.html : undefined,
				path,
				contentType: result.contentType == null ? null : String(result.contentType),
				vary: result.vary == null ? null : String(result.vary),
				headerNames: anonymous ? [] : Object.keys(request.headers ?? {})
			},
			site.env
		);
	const refused =
		/(^|,)\s*(no-store|no-cache|private)\s*(,|$)/i.test(String(result.cacheControl ?? '')) ||
		variesByRequest(result.vary) ||
		(serving.needsTags && pageTags.length === 0 && storableStatus) ||
		judge(true) !== undefined;
	const cacheable =
		(request.method ?? 'GET').toUpperCase() === 'GET' &&
		!request.cookie &&
		setCookie.length === 0 &&
		renderedFor === 0 &&
		!refused &&
		judge(false) === undefined &&
		storableStatus;
	// aggregates applied at store time, so the saving lands in the row (needs `ASSET_AGGREGATES=1`
	// and `bun run build:local -- --cms=drupal`)
	if (!cacheable && typeof result.html === 'string' && site.env?.ASSET_AGGREGATES === '1') {
		site.lastAggregation = {
			path,
			libraries: 0,
			tagsRemoved: 0,
			bytesSaved: 0,
			skipped: 'not-cacheable'
		};
	}
	if (cacheable && typeof result.html === 'string' && site.env?.ASSET_AGGREGATES === '1') {
		const index = await site.aggregateIndex();
		if (index === undefined) {
			site.lastAggregation = {
				path,
				libraries: 0,
				tagsRemoved: 0,
				bytesSaved: 0,
				skipped: 'no-index'
			};
		} else {
			const out = substituteAggregates(result.html, index);
			if (out.replaced.length === 0) {
				site.lastAggregation = {
					path,
					libraries: 0,
					tagsRemoved: 0,
					bytesSaved: 0,
					skipped: 'no-match'
				};
			} else {
				result.html = out.html;
				site.lastAggregation = {
					path,
					libraries: out.replaced.length,
					tagsRemoved: out.tagsRemoved,
					bytesSaved: out.tagsRemoved > 0 ? html0 - out.html.length : 0
				};
			}
		}
	}

	keelTrace(site, 'page-store', {
		path,
		htmlChars: typeof result.html === 'string' ? result.html.length : -1,
		cacheable
	});
	// never elided for an unchanged body: a stale `rendered_at` would age the page out and
	// re-render it every alarm
	if (cacheable) {
		site.sql.exec(
			`INSERT INTO cfw_page (path, status, content_type, html, rendered_at, render_ms, tags, tag_checksum, headers)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         status = excluded.status,
         content_type = excluded.content_type,
         html = excluded.html,
         rendered_at = excluded.rendered_at,
         render_ms = excluded.render_ms,
         tags = excluded.tags,
         tag_checksum = excluded.tag_checksum,
         headers = excluded.headers,
         stale_at = NULL`,
			path,
			status,
			String(result.contentType ?? 'text/html; charset=utf-8'),
			result.html,
			site.nowMs(),
			Number(result.renderMs ?? 0),
			// same statement, not a second update (a separate write cost a row per fill, 9 to 10)
			pageTagList(pageTags),
			tagChecksum(site.sql, pageTags),
			// the module-set policy headers, in the same statement (no extra row per fill)
			encodeModuleHeaders(result.passHeaders)
		);
	}
	// record unstorable paths, or the serve path re-queues the same page on every request; a path the
	// CMS refuses by shape is never queued, and recording it would spend a row per distinct path
	const refusedByShape = serving.pathRefusal?.(path) !== undefined;
	site.noteStorable(path, cacheable, refused && !refusedByShape, renderedFor === 0);
	site.sql.exec('DELETE FROM cfw_fill_queue WHERE path = ?', path);
	// something is cacheable again, so the next tag invalidation has work to do
	site.bumpCoalesced = false;

	// queue on fill, not request, and only for a stored page (the drain re-reads `cfw_page`)
	// gated on a public origin: a mirror only helps a hostname not routed to the Worker, and costs
	// a row per fill
	if (cacheable && site.mirrorBucket() && site.publicFilesOrigin() !== '') {
		queuePageMirror(site.sql, path, site.generation(), site.nowMs());
	}
	// the hot heap image is taken from the alarm's own anonymous render, never a visitor's
	if (cms === 'drupal' && targetPath === undefined) {
		await captureHotImage(site, { alarmFill: true, anonymous: cacheable });
	}

	return {
		filled: path,
		bytes: result.bytes,
		renderMs: result.renderMs,
		pageCache: result.pageCache,
		dynamicCache: result.dynamicCache,
		roles,
		// what this fill paid for, not what the caller predicted
		bootedInFill: !bootedBeforeFill,
		remaining: site.queueDepth(),
		...(cacheable
			? {}
			: {
					page: {
						status,
						contentType: String(result.contentType ?? 'text/html; charset=utf-8'),
						html: result.html,
						renderMs: Number(result.renderMs ?? 0),
						setCookie,
						location: result.location == null ? undefined : String(result.location),
						// only on the uncacheable branch, where every ajax response lands
						passHeaders: passThroughHeaders(result.passHeaders),
						tags: pageTags
					}
				})
	};
}

/**
 * Opens a warm window: one boot, then one fill per WebSocket message (each message resets the CPU
 * budget).
 *
 * Uses `server.accept()`, never `ctx.acceptWebSocket()`: hibernation would discard the interpreter.
 * A non-hibernatable object bills duration, so the window is scoped to one drain.
 */
export async function openFillWindow(site: SitePhpDurableObject): Promise<Response> {
	// an empty queue has nothing to fill, so the socket, its message and the gate entry are skipped;
	// every write that invalidates a page queues its refill, so a later write meets the next tick
	if (site.queueDepth() === 0) {
		return new Response(null, {
			status: 204,
			headers: { [WINDOW_HEADER]: 'skipped:empty-queue' }
		});
	}
	const pair = new WebSocketPair();
	// a pair is exactly two sockets, which is what `Object.values` cannot say on its own
	const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
	server.accept();

	site.windowFills = 0;

	// `void (async ...)()` avoids workerd's "event handler returned a promise" warning (the body
	// answers on the socket)
	server.addEventListener('message', (event) => {
		void (async () => {
			// one fill per message (each has its own CPU budget; batching would spend one on many)
			let payload: Payload;
			try {
				payload = JSON.parse(String(event.data ?? '{}'));
			} catch {
				payload = {};
			}

			if (payload.op === 'close') {
				server.close(1000, 'drained');
				return;
			}

			try {
				const hold = site.backgroundHold();
				if (hold !== undefined) {
					server.send(JSON.stringify({ ok: true, drained: true, held: hold }));
					return;
				}
				const outcome = await site.gate.run(() => site.fillOne(), 'window');
				site.windowFills = (site.windowFills ?? 0) + 1;
				server.send(
					JSON.stringify({
						ok: true,
						fills: site.windowFills,
						booted: !!site.php,
						...outcome
					})
				);
				// nothing left to do; tell the driver rather than making it guess
				if (outcome?.filled === null || (outcome?.remaining ?? 0) === 0) {
					server.send(
						JSON.stringify({ ok: true, drained: true, fills: site.windowFills })
					);
				}
			} catch (e) {
				server.send(JSON.stringify({ ok: false, error: errorMessage(e) }));
			}
		})();
	});

	return new Response(null, { status: 101, webSocket: client });
}

/**
 * Renders every style of one queued upload on the rendering lanes and stores the results.
 *
 * Style URLs come from Drupal, so each derivative matches the identity the page emits; a style the
 * delivery path cannot express is skipped.
 */
export async function deriveStep(
	site: SitePhpDurableObject,
	transport?: DeriveTransport
): Promise<void> {
	if (!eagerDerivativesEnabled(site.env as never) || !site.hasTable('cfw_derive_queue')) return;
	const row = firstRow(
		site.sql.exec('SELECT uri FROM cfw_derive_queue ORDER BY queued_at LIMIT 1')
	) as { uri?: string } | undefined;
	if (row?.uri === undefined) return;
	const uri = String(row.uri);
	site.sql.exec('DELETE FROM cfw_derive_queue WHERE uri = ?', uri);
	const source = await readFile(site.sql, site.fileBuckets(), uri, site.siteName(), () =>
		site.trustedFileSources()
	);
	if (source === undefined) {
		site.lastDerive = { uri, skipped: 'the file is gone' };
		return;
	}
	const listed = (await site.runJson(
		drupalOp(`$out['urls'] = [];
foreach (\\Drupal\\image\\Entity\\ImageStyle::loadMultiple() as $style) {
  $out['urls'][] = $style->buildUrl(json_decode(${phpDouble(JSON.stringify(uri))}));
}`)
	)) as { urls?: unknown[]; error?: string };
	const styles = (Array.isArray(listed.urls) ? listed.urls : [])
		.map((u) => {
			const parsed = new URL(String(u), 'https://derive.local');
			return parseTransformPath(parsed.pathname, parsed.search);
		})
		.filter((p): p is NonNullable<typeof p> => p !== null && p.uri === uri);
	if (styles.length === 0) {
		site.lastDerive = { uri, styles: 0, error: listed.error ?? null };
		return;
	}
	const t0 = Date.now();
	const rendered = await (
		transport ?? laneTransport(site.env.RENDER_LANES as DurableObjectNamespace)
	)(
		source,
		styles.map((s) => s.transform)
	);
	styles.forEach((style, i) => {
		const bytes = rendered.bytes[i];
		if (!bytes) return;
		const format = style.transform.format ?? 'webp';
		putFile(site.sql, derivativeUri(style.id), bytes, {
			nowMs: site.nowMs(),
			mime: `image/${format === 'jpg' ? 'jpeg' : format}`
		});
	});
	site.lastDerive = {
		uri,
		styles: styles.length,
		ms: Date.now() - t0,
		requests: rendered.requests,
		lanes: rendered.lanes
	};
}
