import { carriesUpload, type RenderRequest, requestBody } from '../../drupal/php/site';
import { ATTEMPT_HEADER, attemptKey } from '../../ops/attempt';
import { cronIntervalMs, drupalCronEnabled } from '../../ops/cron-drive';
import { forwardedHeaders } from '../../ops/forwarded-headers';
import { heapIntegrityReport } from '../../ops/heap-integrity';
import { hibernationEligible } from '../../ops/hibernation';
import {
	hasSessionCookie,
	isAuthenticatedRequest,
	ROLES_HEADER,
	secondsUntilUtcReset
} from '../../ops/meters/auth-budget';
import { readOnlyResponse } from '../../ops/meters/degrade';
import { integrityReport } from '../../ops/module/integrity';
import { ReplicaRequiresPrimary } from '../../ops/replica/policy';
import { claimed, FIRST_RUN_KEY, needsSetup, setupResponse } from '../../ops/setup-page';
import { bearerToken, ownerTokenMatches } from '../../ops/site/secrets';
import { storesPath } from '../../ops/store-rule';
import { isNavigation, warmingResponse } from '../../ops/warm/page';
import type { SitePhpDurableObject } from '../../site-do';
import { DIAG_EXEC_COUNTERS_PHP } from '../../site/generated/assets';
import { type Cms, cmsOf } from '../../util/cms';
import { phpScript } from '../../util/php';
import { jsonError } from '../../util/reply';
import { firstRow } from '../../util/sql';
import { noteUnclassifiedCookies } from '../../wordpress/cookies';
import { FRESH_FIRST_RETRY_HEADER } from '../fresh/first';
import { runFreshFirst } from '../fresh/first-run';
import { GrowthRefused } from '../growth/cap';
import { isHeavyRoute, learnedHeavy } from '../heavy-routes';
import { holdBudgetMs, holdWhile } from '../hold';
import { incarnation, isolateResidency, retainInterpreterEnabled } from '../isolate';
import { alarmDelayMs, alarmShape, fillSettleMs, shellAssemblyEnabled } from '../levers';
import { CFW_HEADER_VERSION, FILL_QUEUE_MAX, SERVE_REQUESTS_FLUSH } from '../limits';
import {
	changesPages,
	dropPrivatePages,
	isRenderAhead,
	renderAhead,
	sessionState,
	storePrivatePage
} from '../private-page';
import {
	armRebuildAlarm,
	containerOwed,
	holdRender,
	REBUILD_JOB,
	rebuildCompilesOnly,
	rebuildJob,
	renderHeld,
	startRebuild
} from '../rebuild';
import { renderJobCut, renderJobOpen, RenderPending, renderPendingResponse } from '../render-job';
import { handsBackSession } from '../replica/role';
import { sliceWallMs } from '../slice-budget';
import { awaitLeaseFree, busyResponse, leaseHeld } from '../slice-lease';
import { continuationOpen, cutJobName } from '../stepper';
import type { PageRow } from '../types';

/** the values of `x-cfw-phase` a WordPress request may carry, sent by the owner token only */
const WORDPRESS_PHASES = new Set([
	'boot-only',
	'load',
	'render',
	'probe',
	'stop-includes',
	'stop-init'
]);

/**
 * Cache-table rows a render wrote, above which it counts as the cold first render of its route.
 *
 * Measured 2026-12-25 on one site: a route's first render wrote 19-141 rows to the cache tables
 * (tally 25-389), and every render after it wrote 1-2 (tally 3-6). Twelve sits between the two.
 */
const COLD_RENDER_CACHE_ROWS = 12;

/** a shell render the growth cap refused is no shell; the inline render answers, paged if it must */
const capRefusedAsNoShell = (e: unknown): undefined => {
	if (e instanceof GrowthRefused) return undefined;
	throw e;
};

/** when a non-navigation request that waits on a render job stops waiting */
const waitUntil = new WeakMap<Request, number>();

/** rows written to the cache tables (and the overflow tally, which can hide one) so far */
function cacheRowsWritten(site: SitePhpDurableObject): number {
	let rows = 0;
	for (const [table, n] of Object.entries(site.rowsByTable ?? {})) {
		if (table.startsWith('cache') || table === '?other') rows += n;
	}
	return rows;
}

/**
 * The serving path; `x-cfw-cache` says which of three outcomes answered.
 *
 * `HIT` answers from SQL without PHP, `RENDER` rendered in this invocation, `MISS` returned a
 * placeholder and left the alarm chain to fill. Inline rendering buys wall time, not CPU, and is
 * skipped unless the estimate fits the budget (in practice, the interpreter is already up).
 */
export async function serve(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	site.ensureServeTables();
	const path = url.searchParams.get('path') ?? '/';
	const t0 = Date.now();
	// a slice holds the interpreter for at most its wall budget; a visitor waits for it, then renders
	const bound = sliceWallMs(site.env) + (isNavigation(request) ? 0 : holdBudgetMs(site.env));
	if (!(await awaitLeaseFree(site, bound))) return busyResponse(request);

	// a lane refuses until it is `SERVING`, so the router needs no readiness cache
	if (site.isPoolLane() && site.replicaStage() !== 'SERVING') {
		// answered rather than thrown: the one refusal raised before any interpreter exists
		return site.replicaHandoff(
			new ReplicaRequiresPrimary(
				'serve',
				`this replica is ${site.replicaStage()} and is not taking traffic`
			),
			true
		);
	}

	// a stale replica must not answer: a 503 carrying both generations sends the router to the
	// primary (only as strong as the clock advancing on every change; `replica/generation-fence.spec.ts`)
	const fence = site.fenceRefusal(request);
	if (fence.refuse) {
		return Response.json(
			{
				stale: true,
				applied: fence.applied,
				required: fence.required,
				reason: 'this replica has not applied the generation the caller requires'
			},
			{
				status: 503,
				headers: {
					'retry-after': '1',
					'x-cfw-cache': 'STALE',
					'x-cfw-generation': String(site.generation()),
					'x-cfw-applied-generation': String(fence.applied),
					'x-cfw-required-generation': String(fence.required)
				}
			}
		);
	}

	// a half-migrated site must not render (truncated pages would reach the edge): 503 with
	// Retry-After; a page request arms provisioning because `/migrate` is gated
	if (site.neverMigrated()) {
		await site.requestProvision();
		return warmingResponse({
			stage: 'migrating',
			retryAfterSeconds: 2,
			request,
			headers: {
				'x-cfw-migrate': 'starting',
				'x-cfw-migrate-state': 'queued'
			}
		});
	}

	const partial = site.migratePartial();
	if (partial) {
		return warmingResponse({
			stage: 'migrating',
			// seconds, and short: the alarm chain re-arms at +1 ms
			retryAfterSeconds: 1,
			request,
			headers: {
				'x-cfw-migrate': `${partial.chunk}/${partial.chunks}`,
				'x-cfw-migrate-state': partial.state
			}
		});
	}
	// a claim or a flush cut across invocations holds the site: the claim and a first install are not
	// renderable until they finish. A cut container rebuild and a cut module enable are not held: a
	// render reads the stored container, which the job replaces in one step (`renderHeld` answers
	// when none is stored)
	if (
		continuationOpen(site) &&
		!renderJobCut(site) &&
		cutJobName(site) === REBUILD_JOB &&
		!rebuildCompilesOnly(rebuildJob(site))
	) {
		return warmingResponse({
			stage: 'installing',
			retryAfterSeconds: 2,
			request,
			headers: { 'x-cfw-install': 'continuing' }
		});
	}
	site.serveRequestsPending = (site.serveRequestsPending ?? 0) + 1;
	if (site.serveRequestsPending >= SERVE_REQUESTS_FLUSH) site.flushServeRequests();

	// an unclaimed site shows its owner the way in: uid 1 ships with an empty hash, so nothing
	// can sign in until `/firstrun` mints a password; after the migration guards and the counter
	if (needsSetup(request, claimed(site))) {
		return setupResponse(site.canonicalOrigin(url.origin), {
			'x-cfw-serve-ms': String(Date.now() - t0),
			'x-cfw-v': CFW_HEADER_VERSION
		});
	}

	// the read-only rung is checked before the cache read: a non-`GET` must be refused
	// whether or not a cached copy exists, because it would write
	const degraded = site.degradation();
	if (!degraded.writes && request.method !== 'GET' && request.method !== 'HEAD') {
		return readOnlyResponse(secondsUntilUtcReset(Date.now()), degraded);
	}

	// a submission is never answered from `cfw_page` (the row holds an anonymous `GET`, so a `POST`
	// would get the empty form back with a 200 and never run Drupal); sessions likewise
	const cms = cmsOf(site.env) as Cms;
	const authenticated = isAuthenticatedRequest(request, cms);
	if (authenticated && cms === 'wordpress') noteUnclassifiedCookies(request);
	// a CMS that stores nothing in this environment has no row to read and no fill to wait for
	const stores = storesPath(cms, site.env, path);
	const cacheable =
		(request.method === 'GET' || request.method === 'HEAD') && !authenticated && stores;
	const hit = cacheable
		? firstRow(
				site.sql.exec<PageRow>(
					'SELECT status, content_type, html, rendered_at, render_ms, headers, tags FROM cfw_page WHERE path = ?',
					path
				)
			)
		: undefined;

	if (hit) {
		return site.pageResponse(hit, 'HIT', Date.now() - t0, {
			// the gated lane answered (tables not ready, or `lane=gate` forced it)
			'x-cfw-lane': 'php-gate'
		});
	}

	// before the claim a missing container starts its job and holds; a claimed site renders, so it
	// compiles on the request and the job only replaces what is stored
	if (
		renderHeld(site) ||
		(site.metaGet(FIRST_RUN_KEY) === null &&
			containerOwed(site) &&
			site.containerMissing() &&
			startRebuild(site, 'container').ok)
	) {
		await site.setAlarmAt(site.nowMs() + 1, true);
		await holdRender(site, request);
		if (renderHeld(site))
			return warmingResponse({
				stage: 'rebuilding',
				retryAfterSeconds: 2,
				request,
				headers: { 'x-cfw-rebuild': 'running' }
			});
	}
	if (containerOwed(site)) await armRebuildAlarm(site);

	// queued before the inline attempt as the safety net; never for a session (the chain would
	// publish an admin's 403) or a path observed unstorable (each queue entry costs a boot);
	// `FILL_QUEUE_MAX` bounds the table
	const queueable =
		!authenticated &&
		stores &&
		degraded.queue &&
		site.queueDepth() < FILL_QUEUE_MAX &&
		!site.isUnstorable(path);
	if (queueable) {
		// priority 0: a visitor is holding a connection open (a FIFO queue served misses after
		// every prefill: p50 19,004 ms); `DO UPDATE` promotes a queued path
		site.sql.exec(
			`INSERT INTO cfw_fill_queue (path, queued_at, priority) VALUES (?, ?, 0)
               ON CONFLICT(path) DO UPDATE SET priority = 0`,
			path,
			site.nowMs()
		);
	}
	// a pending alarm is not enough: the queue drains and `alarm()` re-arms 240 s out, so pull
	// it in whenever it is further away than the next tick
	// a WordPress request that queued nothing leaves the alarm no fill to drain, and the firing
	// still costs a row, a billed invocation and a wait on the gate for the whole render
	const shape = alarmShape(site.env);
	if (shape !== 'end-sync' && (cms !== 'wordpress' || queueable || site.queueDepth() > 0)) {
		const soon = site.nowMs() + (shape === 'delay' ? alarmDelayMs(site.env) : 1);
		const existing = await site.storage.getAlarm();
		if (existing === null || existing > soon + 50) {
			await site.setAlarmAt(soon);
		}
	}

	// `fetch()` holds the gate, so `fillOne()` must not re-enter it; `ctx.waitUntil()` would put
	// the CPU on the same budget
	const budgetMs = site.inlineBudgetMs(url);
	const estimateMs = site.estimateRenderMs();
	// a cold object refuses on `!this.php`, not on the budget; a `MISS` at the top rung answers 503
	// rather than spend ~13 rows
	if (!degraded.render) {
		return readOnlyResponse(secondsUntilUtcReset(Date.now()), degraded);
	}
	const submission = request.method !== 'GET' && request.method !== 'HEAD';
	// a path the chain proved it cannot store (Drupal marks `/user/password` `private, no-store`)
	// never converges on an idle object, so lift the refusal for paths observed unstorable
	const unfillable = submission || authenticated || !stores || site.isUnstorable(path);
	const coldBoot = !site.php;
	let inline = '0';
	if (budgetMs <= 0 || url.searchParams.get('inline') === '0') {
		// an explicit lever is honoured even here; it is how a test forces a `MISS`
		inline = 'off';
	} else if (estimateMs > budgetMs && !unfillable) {
		// diverting to the chain is the same dead end the boot gate just declined
		inline = 'over-budget';
	} else {
		// try the stored shell before a render, never for a submission or with the lever off; a
		// fragment render (4-5 ms) beats the page (20-21 ms) even on a cold object
		if (
			authenticated &&
			hasSessionCookie(request.headers.get('cookie')) &&
			!submission &&
			shellAssemblyEnabled(site.env) &&
			// the shell render is flat and runs in one storage transaction the platform resets after 30 s
			!path.startsWith('/admin/reports/') &&
			!isHeavyRoute(site.env, request.method, path) &&
			!learnedHeavy(site, path, request.method)
		) {
			const cookieHeader = request.headers.get('cookie') ?? '';
			const shellOrigin = site.canonicalOrigin(url.origin);
			let assembled = await site
				.assembleFor(path, cookieHeader, shellOrigin)
				.catch(capRefusedAsNoShell);
			// nothing stored for this path, so seed one from this visitor (`assembleFor()` still
			// gates serving on each uid's byte-equality proof)
			if (
				assembled === undefined &&
				// a healthy site is not seeded: the harvest is a cold render after every write
				!site.degradation().cron &&
				!site.shellSeedFailed.has(path) &&
				site.shellRows(path) === 0
			) {
				let seedRefused = false;
				assembled = await site
					.seedShellFrom(path, cookieHeader, shellOrigin)
					.catch((e: unknown) => {
						seedRefused = e instanceof GrowthRefused;
						return capRefusedAsNoShell(e);
					});
				// a page whose theme placeholders nothing can never be a shell; retrying would
				// harvest per request. A harvest the cap refused says nothing about the page.
				if (assembled === undefined && !seedRefused) site.shellSeedFailed.add(path);
			}
			if (assembled) {
				return new Response(assembled.html, {
					status: 200,
					headers: new Headers({
						'content-type': 'text/html; charset=UTF-8',
						// a shell is shared; the assembled page is one visitor's
						'cache-control': 'private, no-store',
						// only a `cached` verdict assembled anything; the other two answer from the
						// visitor's own harvest
						'x-cfw-cache': assembled.verified === 'cached' ? 'ASSEMBLED' : 'VERIFY',
						'x-cfw-shell-verified': assembled.verified,
						'x-cfw-generation': String(site.generation()),
						'x-cfw-shell-holes': String(assembled.holes),
						'x-cfw-serve-ms': String(Date.now() - t0),
						// see `rolesOf()`: `roleSeen` is keyed by cookie, so omitting this starves
						// the plan tier for the session
						...(assembled.roles && assembled.roles.length > 0
							? { [ROLES_HEADER]: assembled.roles.join(',') }
							: {}),
						'x-cfw-v': CFW_HEADER_VERSION
					})
				});
			}
		}
		// a submission renders with the method and body that arrived; the cookie rides on both or
		// Drupal renders uid 0 and denies create routes
		const cookie = request.headers.get('cookie') ?? '';
		// pinned on the way past, so a later forged host cannot change the origin
		const origin = site.canonicalOrigin(url.origin);
		// Drupal's flood control keys on this; without it one bucket locks everyone out of
		// /user/login
		const clientIp = request.headers.get('cf-connecting-ip') ?? '';
		// `Request::create()` defaults the iframe-upload header to a match, which wraps every AJAX
		// response in a textarea
		const accept = request.headers.get('accept') ?? '';
		const bearer = bearerToken(request.headers.get('authorization'));
		const bearerIsOwner =
			bearer !== undefined && (await ownerTokenMatches(site.secretStore(), bearer));
		const forwarded = forwardedHeaders(request.headers, bearerIsOwner);
		const phase = request.headers.get('x-cfw-phase') ?? '';
		if (bearerIsOwner && cms === 'wordpress' && WORDPRESS_PHASES.has(phase)) {
			forwarded['x-cfw-phase'] = phase;
		}
		const headers = Object.keys(forwarded).length === 0 ? {} : { headers: forwarded };
		const posted =
			request.method === 'GET' || request.method === 'HEAD'
				? null
				: new Uint8Array(await request.clone().arrayBuffer());
		const contentType = request.headers.get('content-type') ?? '';
		if (posted !== null && carriesUpload(contentType, posted)) site.uploadSeen = true;
		const inbound: RenderRequest =
			posted === null
				? cookie
					? { origin, cookie, clientIp, accept, ...headers }
					: { origin, clientIp, accept, ...headers }
				: {
						origin,
						clientIp,
						accept,
						...headers,
						method: request.method,
						// decoded strictly, so a non-UTF-8 body (a file upload) travels as base64
						...requestBody(posted),
						contentType,
						cookie
					};
		// asked before the render, since a lane without the session hands back anyway;
		// `holdsSession()` chases one catch-up (closes the 20-62 s window)
		if (handsBackSession(site, cookie) && (await site.sessionReach(cookie)) === 'absent') {
			return site.replicaHandoff(
				new ReplicaRequiresPrimary('session', 'the session has not reached this lane'),
				true
			);
		}
		// a repeat of an attempt that already started may have landed, so it is refused
		const attempt =
			posted === null ? undefined : attemptKey(request.headers.get(ATTEMPT_HEADER));
		if (attempt !== undefined && site.metaGet(attempt) !== null) {
			return new Response(null, {
				status: 503,
				headers: { [ATTEMPT_HEADER]: 'started' }
			});
		}
		site.pendingAttempt = attempt;
		const own = authenticated && cms === 'drupal' && !site.isReplica();
		// a form may change what no tag names: the writer's pages go, other sessions keep theirs
		if (own && submission && changesPages(path)) {
			dropPrivatePages(site, (await sessionState(site, cookie))?.sid);
		}
		const session =
			own && request.method === 'GET' ? await sessionState(site, cookie) : undefined;
		// the registry may reset the object before the run, and a lock may hold a POST render
		let outcome: Awaited<ReturnType<typeof runFreshFirst>>;
		let renderCacheRows: number | undefined;
		try {
			outcome = await runFreshFirst(site, {
				method: request.method,
				path,
				retryHeader: request.headers.get(FRESH_FIRST_RETRY_HEADER),
				cookie,
				render: () => {
					const before = cacheRowsWritten(site);
					return site.fillOne(path, undefined, undefined, inbound).finally(() => {
						site.pendingAttempt = undefined;
						renderCacheRows = cacheRowsWritten(site) - before;
					});
				}
			});
		} catch (e) {
			if (e instanceof RenderPending) {
				// a non-navigation waits while a render job runs, then renders again, until the budget ends
				if (!isNavigation(request)) {
					const until = waitUntil.get(request) ?? Date.now() + holdBudgetMs(site.env);
					waitUntil.set(request, until);
					const left = until - Date.now();
					if (left > 0 && (await holdWhile(() => renderJobOpen(site), left)))
						return serve(site, request, url);
				}
				return renderPendingResponse(request.method, accept);
			}
			throw e;
		}
		// a lane without the session hands back rather than serving anonymous (the row arrives by
		// replication: 41 of 240 logged out on a 16-lane pool); a uid 0 `GET` mutated nothing
		if (
			handsBackSession(site, cookie) &&
			!(outcome.roles ?? []).some((role) => role !== 'anonymous')
		) {
			// returned, never thrown: outside the try that converts `ReplicaRequiresPrimary`, a
			// throw answered 1101 (`replicaHandoff()` still applies `didMutate()`)
			return site.replicaHandoff(
				new ReplicaRequiresPrimary('session', 'the session is not in this lane yet')
			);
		}
		if (outcome.page) {
			// not `pageResponse()`, which hardcodes a cacheable `cache-control`; a submission's
			// response must not be stored
			const headers = new Headers({
				'content-type': outcome.page.contentType,
				'cache-control': 'private, no-store',
				'x-cfw-cache': 'RENDER',
				'x-cfw-generation': String(site.generation()),
				'x-cfw-method': String(request.method),
				'x-cfw-serve-ms': String(Date.now() - t0),
				// the edge plan drops a cold render; unset means this response rendered nothing
				...(renderCacheRows === undefined
					? {}
					: {
							'x-cfw-render-cold':
								renderCacheRows >= COLD_RENDER_CACHE_ROWS ? '1' : '0'
						}),
				// what the edge plan is keyed on; a client presents a cookie and is told its role
				// set
				...(outcome.roles && outcome.roles.length > 0
					? { [ROLES_HEADER]: outcome.roles.join(',') }
					: {}),
				'x-cfw-v': CFW_HEADER_VERSION
			});
			await storePrivatePage(
				site,
				{ cookie, path },
				session,
				{ ...outcome.page, roles: outcome.roles },
				isRenderAhead(request)
			);
			// a form's redirect is followed at once, so its target renders while the reply travels
			const followed = outcome.page.location;
			if (own && submission && followed && accept.includes('text/html')) {
				renderAhead(site, request, followed);
			}
			// what a front-worker plan is fenced by; without it any write anywhere drops the plan
			if ((outcome.page.tags?.length ?? 0) > 0) {
				headers.set('x-cfw-page-tags', JSON.stringify(outcome.page.tags));
			}
			// appended, never set: a login can emit more than one, and `set` would drop the session
			for (const line of outcome.page.setCookie) {
				headers.append('set-cookie', line);
			}
			if (outcome.page.location) {
				headers.set('location', outcome.page.location);
			}
			// ajax.js refuses a response with no `X-Drupal-Ajax-Token` unless the URL was declared
			// trusted
			for (const [name, value] of Object.entries(outcome.page.passHeaders ?? {})) {
				headers.set(name, value);
			}
			return new Response(String(outcome.page.html ?? ''), {
				status: outcome.page.status,
				headers
			});
		}
		if (outcome.filled === path) {
			const fresh = firstRow(
				site.sql.exec<PageRow>(
					'SELECT status, content_type, html, rendered_at, render_ms, headers, tags FROM cfw_page WHERE path = ?',
					path
				)
			);
			if (fresh) {
				return site.pageResponse(fresh, 'RENDER', Date.now() - t0, {
					'x-cfw-lane': 'php-gate',
					'x-cfw-inline-budget-ms': String(budgetMs),
					'x-cfw-inline-estimate-ms': String(estimateMs),
					// what the fill reported paying for; `coldBoot` is the pre-gate decision and
					// they disagree when an alarm boots the object meanwhile
					'x-cfw-inline-boot': outcome.bootedInFill ? '1' : '0',
					'x-cfw-inline-boot-predicted': coldBoot ? '1' : '0',
					// the edge plan's key component
					...(outcome.roles && outcome.roles.length > 0
						? { [ROLES_HEADER]: outcome.roles.join(',') }
						: {}),
					// the wall clock could not time the render, so an estimate of 0 does not mean
					// it was free
					'x-cfw-render-clock': site.renderClockUnmeasurable ? 'unmeasurable' : 'ok'
				});
			}
		}
		// a render that threw is not a queued page: `warming` would retry the same failing render
		// forever, so it gets the exception (the log line is the only place it is visible)
		if (outcome.failed === path && outcome.error && outcome.notReady !== true) {
			console.error(
				`cfw render failed: ${path}: ${outcome.error}` +
					(outcome.raw ? ` -- ${outcome.raw}` : '')
			);
			return Response.json(
				{ ok: false, error: outcome.error, path },
				{
					status: 500,
					headers: {
						'cache-control': 'private, no-store',
						'x-cfw-cache': 'ERROR',
						'x-cfw-lane': 'php-gate',
						'x-cfw-inline': 'failed',
						'x-cfw-generation': String(site.generation()),
						// still queued against its three strikes, as the warming answer reports
						'x-cfw-queue-depth': String(site.queueDepth()),
						'x-cfw-serve-ms': String(Date.now() - t0),
						'x-cfw-v': CFW_HEADER_VERSION
					}
				}
			);
		}
		// no page, no stored row and nothing thrown: the fill has not happened yet
		inline = 'failed';
	}

	// 503, not 202: a 202 can be indexed with "warming" as the page's content
	// `x-cfw-queued` reports the actual outcome (an authenticated miss queues nothing)
	const shedLanes = site.laneHeaders();
	return warmingResponse({
		stage: 'warming',
		// seconds, short because the fill is queued and the alarm re-arms fast
		retryAfterSeconds: 1,
		request,
		headers: {
			'x-cfw-cache': 'MISS',
			'x-cfw-lane': 'php-gate',
			'x-cfw-generation': String(site.generation()),
			'x-cfw-queued': queueable ? '1' : '0',
			// what the retry is waiting on, so a shed is distinguishable from a fill in progress
			'x-cfw-retry-serves': queueable ? 'fill' : 'inline',
			'x-cfw-queue-depth': String(site.queueDepth()),
			'x-cfw-miss-ms': String(Date.now() - t0),
			'x-cfw-serve-ms': String(Date.now() - t0),
			'x-cfw-php-booted': site.php ? '1' : '0',
			'x-cfw-inline': inline,
			'x-cfw-inline-budget-ms': String(budgetMs),
			'x-cfw-inline-estimate-ms': String(estimateMs),
			// the pool is advertised from the shed path too, since a shedding primary is when the
			// router most needs to know one exists
			...shedLanes
		}
	});
}

/**
 * The fill queue, and a way to drain it.
 *
 * The recovery lever for a reset loop: a queue deeper than one batch can kill the isolate inside
 * the alarm and the next alarm retries the same batch (103 entries on a deployed free worker);
 * `recycleIfOversized()` runs between invocations and cannot reach it. `drop` takes a count,
 * oldest first (those already failed a batch).
 */
export async function queue(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	site.ensureServeTables();
	const action = url.searchParams.get('action') ?? 'list';
	const depth = site.queueDepth();
	if (action === 'list') {
		return Response.json({
			ok: true,
			depth,
			queue: site.sql
				.exec(
					'SELECT path, attempts, last_error, priority FROM cfw_fill_queue ' +
						'ORDER BY priority, queued_at LIMIT 200'
				)
				.toArray()
		});
	}
	if (action !== 'drop') {
		return jsonError(`unknown action ${action}; use list or drop`, 400);
	}
	// the whole queue unless a count is given; asking an operator to guess a depth they cannot read
	// is useless
	const asked = Number(url.searchParams.get('n') ?? '0');
	const limit = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : depth;
	site.sql.exec(
		'DELETE FROM cfw_fill_queue WHERE path IN (' +
			'SELECT path FROM cfw_fill_queue ORDER BY priority, queued_at LIMIT ?)',
		limit
	);
	const after = site.queueDepth();
	return Response.json({
		ok: true,
		before: depth,
		dropped: depth - after,
		after
	});
}

/** serving counters, residency, retention, fill hold, cron and hibernation state for this object */
export async function serveStats(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	site.ensureServeTables();
	// probed only when an interpreter exists (the probe runs PHP and would boot one: 1,398 ms, 96
	// MiB); `parkProbed` says whether it ran
	// a slice that holds the interpreter is not interrupted by a probe either
	const idle = site.php !== undefined && !leaseHeld(site);
	if (idle) await site.parkState();
	const stats = site.serveStatsSync();
	// what the exec router served per program and outcome, on `?exec=1` and only from an
	// existing interpreter (it runs PHP)
	const exec =
		idle && url.searchParams.get('exec') === '1'
			? await site.runJson(phpScript(DIAG_EXEC_COUNTERS_PHP)).catch(() => null)
			: null;
	return Response.json({
		...stats,
		exec,
		moduleIntegrity: integrityReport(site.moduleIntegrity),
		heapIntegrity: heapIntegrityReport(site.heapIntegrity),
		// other objects' interpreters share this isolate's 128 MiB
		isolate: isolateResidency(),
		incarnation: incarnation(site, site.php, site.phpBootedAt),
		retention: {
			enabled: retainInterpreterEnabled(site.env),
			adoptions: site.retentionAdoptions,
			last: site.lastRetention ?? null,
			bootBesideResident: site.bootBesideResident ?? null
		},
		fillHold: {
			settleMs: fillSettleMs(site.env),
			holds: site.fillHolds,
			last: site.lastFillHold ?? null,
			until: site.backgroundHold() ?? null
		},
		// the two `ctx.storage` reads are Promises, so they cannot be in the synchronous half PHP
		// calls
		cron: {
			enabled: drupalCronEnabled(site.env),
			lastRunMs: (await site.storage.get<number>('cronLastRunMs')) ?? null,
			intervalMs: cronIntervalMs(site.env)
		},
		hibernation: hibernationEligible({
			pendingAlarm: (await site.storage.getAlarm()) !== null,
			outboundSocket: site.mailSocketOpen === true
		})
	});
}
