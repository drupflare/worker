import { degradeHeaders } from '../ops/meters/degrade';
import { noteLimit } from '../ops/meters/platform-limits';
import { ReplicaRequiresPrimary } from '../ops/replica/policy';
import { isNavigation, warmingResponse } from '../ops/warm/page';
import type { SitePhpDurableObject } from '../site-do';
import { jsonError } from '../util/reply';
import { admissionOn, admissionWaitMs, admit } from './admission';
import { ArenaBusy, arenaBusyResponse, ownerHash } from './arena';
import { elasticAsk, serveElastic } from './elastic-diag';
import { identityOf, settleFence } from './fence';
import { recordInDeployment } from './fleet';
import { FRESH_FIRST_RETRY_HEADER, FRESH_FIRST_RETRY_VALUE } from './fresh/first';
import {
	GrowthRefused,
	enterGrowthExempt,
	growthPhaseExempt,
	growthRefusedResponse,
	leaveGrowthExempt,
	syncGrowthCap
} from './growth/cap';
import { growthRouteOf } from './growth/log';
import { GROWTH_RETRY_VALUE, effectsSince, growthRetryEnabled } from './growth/retry';
import { HOLD_POLL_MS, holdBudgetMs, resendable } from './hold';
import { alarmShape, sleepBudgetMs } from './levers';
import { adoptRetained } from './retention';
import { isGatedRoute } from './route-gates';
import { auditOwnerCall } from './routes/audit';
import { route as routeImpl, withKvGrant } from './serve';
import { sliceWallMs } from './slice-budget';
import { awaitLeaseFree, busyResponse } from './slice-lease';
import { busyGates } from './stats';

/** a body this size is buffered so a request the arena refused can be sent again; a larger one is not retried */
const REPLAY_BODY_MAX = 64 * 1024;

/**
 * Runs `fetchRequest`, holding a request the arena refused until the arena frees or the hold ends. A
 * refusal happens at boot, before any PHP runs, so the same request is sent again. A body over
 * `REPLAY_BODY_MAX` is not buffered, so it is sent again only while PHP has not read it. Navigations
 * are answered at once with the loading page.
 */
export async function fetchHeld(site: SitePhpDurableObject, request: Request): Promise<Response> {
	const { method } = request;
	const bodied = method !== 'GET' && method !== 'HEAD';
	const length = Number(request.headers.get('content-length'));
	const bytes =
		bodied && length > 0 && length <= REPLAY_BODY_MAX ? await request.arrayBuffer() : undefined;
	const until = Date.now() + (isNavigation(request) ? 0 : holdBudgetMs(site.env));
	const send = () =>
		bytes === undefined
			? request
			: new Request(request.url, { method, headers: request.headers, body: bytes });
	for (;;) {
		try {
			return await fetchRequest(site, send());
		} catch (error) {
			if (!(error instanceof ArenaBusy)) throw error;
			if (!resendable(bytes !== undefined, request) || Date.now() >= until)
				return arenaBusyResponse(request);
			await new Promise<void>((resolve) => setTimeout(resolve, HOLD_POLL_MS));
		}
	}
}

/** serves one request: routes it, hands refusals to the primary, classifies platform limits */
export async function fetchRequest(
	site: SitePhpDurableObject,
	request: Request
): Promise<Response> {
	if (site.retired) return jsonError('this site was retired', 410);
	// before any bookkeeping below, so a refusal leaves the in-flight count and arming untouched
	// a slice holds the lease for at most its wall budget, so a gated route waits that long for it
	if (isGatedRoute(new URL(request.url).pathname)) {
		const bound = sliceWallMs(site.env) + (isNavigation(request) ? 0 : holdBudgetMs(site.env));
		if (!(await awaitLeaseFree(site, bound))) {
			busyGates.lease += 1;
			return busyResponse(request);
		}
	}
	adoptRetained(site);
	recordInDeployment(site);
	// one allowance per invocation; an alarm overlapping this request shares it until either
	// ends
	site.sleepBudget = { remainingMs: sleepBudgetMs(site.env, 'request') };
	// in-flight requests are the queue (one request at a time); peak, since the alarm reads
	// and resets it per window
	site.inflight = (site.inflight ?? 0) + 1;
	if (site.inflight > (site.inflightPeak ?? 0)) site.inflightPeak = site.inflight;
	site.holdArming();
	// the monotonic total, not the ring's length (capped at 20, so the comparison below
	// saturates and the handoff stops after 20 refusals)
	const refusalsBefore = site.replicaRefusalsTotal;
	const forwardBefore = site.lastForward;
	site.sliceWrites = 0;
	site.effectBase = undefined;
	// only the front worker sets this header (the hop strips an inbound one), so only its repeat of a
	// refusal or of an abort runs under the fresh-attempt allowance
	site.growthRetry =
		growthRetryEnabled(site.env) &&
		[GROWTH_RETRY_VALUE, FRESH_FIRST_RETRY_VALUE].includes(
			request.headers.get(FRESH_FIRST_RETRY_HEADER) ?? ''
		);
	const requestUrl = new URL(request.url);
	site.growthRoute = growthRouteOf(
		request.method,
		requestUrl.pathname,
		requestUrl.searchParams.get('path')
	);
	const exempt = growthPhaseExempt(request);
	if (exempt) enterGrowthExempt(site);
	else syncGrowthCap(site);
	site.identityAtStart = identityOf(site);
	const routed = () => routeImpl(site, request);
	const routeRun =
		admissionOn(site.env) && exempt && isGatedRoute(requestUrl.pathname)
			? () => admitRoute(site, request, requestUrl.pathname, routed)
			: routed;
	try {
		const linearBefore = site.heapNow();
		const reusedBefore = site.heapsReused ?? 0;
		site.resetBridgeBytes();
		const ask = elasticAsk(site, request);
		const res = ask ? await serveElastic(site, ask, routeRun) : await routeRun();
		if (site.env.COMMIT_SYNC === '1') await site.storage.sync();
		// the wipe is done; anything below would write into the emptied storage
		if (site.retired) return res;
		site.noteDemand(request, linearBefore, reusedBefore);
		// a refusal PHP caught is still a refusal (Drupal's session handler turns it into a
		// 500 the catch below never sees)
		// only when nothing was forwarded: a forwarded batch already committed on the primary,
		// and a retry would apply it twice
		const refusal = site.replicaRefusals.at(-1);
		if (
			res.status >= 500 &&
			site.replicaRefusalsTotal > refusalsBefore &&
			site.lastForward === forwardBefore &&
			refusal !== undefined
		) {
			return site.replicaHandoff(refusal);
		}
		await auditOwnerCall(site, request, res.status);
		await settleFence(site, request.headers.get('cookie'));
		return withTagDeltas(site, withKvGrant(site, request, withDegradeHeaders(site, res)));
	} catch (e) {
		// refused before any PHP ran, so the caller retries it rather than log a 500
		if (e instanceof ArenaBusy) throw e;
		// the interpreter is already dropped; the front worker repeats a safe method on a fresh one
		if (e instanceof GrowthRefused) {
			if (e.standIn) site.growthStandIns = (site.growthStandIns ?? 0) + 1;
			else if (e.rolledBack) site.rolledBackRuns = (site.rolledBackRuns ?? 0) + 1;
			const writes = !e.rolledBack
				? 'unknown'
				: (site.sliceWrites ?? 0) > 0
					? 'earlier'
					: 'none';
			// no run or slice committed in this request, so a stand-in cannot have left an effect
			const effects =
				e.standIn && site.effectBase === undefined && writes !== 'earlier'
					? 'none'
					: effectsSince(site, site.effectBase);
			return growthRefusedResponse(request.method, writes, effects);
		}
		// a replica meeting work it may not do is the guard working; send the caller to the
		// primary
		// an uncommitted forward is retry-safe (the lane rolled back and the primary refused
		// the batch whole)
		if (e instanceof ReplicaRequiresPrimary) {
			return site.replicaHandoff(e, e.capability === 'forward');
		}
		// classified and rethrown, around both lanes (the fast lane reads storage outside the
		// gate)
		noteLimit(site.limitTally, e);
		site.noteRangeError(e, 'fetch', request);
		await auditOwnerCall(site, request, 500);
		throw e;
	} finally {
		if (exempt) leaveGrowthExempt(site);
		site.growthRetry = false;
		site.inflight = Math.max(0, (site.inflight ?? 1) - 1);
		if (site.inflight === 0) site.growthRoute = undefined;
		site.releaseArming();
		// a failed move must not fail the request
		if (alarmShape(site.env) === 'end-sync') await site.settleAlarmEnd().catch(() => {});
	}
}

/**
 * Marks every response with the degradation band (so `reduced` is visible before the final
 * 503); at `normal` the response passes untouched.
 */
/** the tags a bump named as more than this many are sent as none, which drops every plan: safe */
const TAG_DELTA_MAX = 16;

/** past this many header bytes the deltas are sent as none, so the front worker falls back */
const TAG_DELTA_HEADER_MAX = 4096;

/**
 * Stamps the recent bumps' tags on a response, for the front worker's plan fences.
 *
 * A bump with too many tags, or a header too long, is sent as a null (or not at all), and the front
 * worker treats either as a bump that drops its plans.
 */
function withTagDeltas(site: SitePhpDurableObject, res: Response): Response {
	if (res.status === 101 || res.webSocket) return res;
	const deltas = site.tagDeltas.map(([gen, tags]) => [
		gen,
		tags !== null && tags.length <= TAG_DELTA_MAX ? tags : null
	]);
	let value = JSON.stringify(deltas);
	if (value.length > TAG_DELTA_HEADER_MAX) value = '[]';
	const headers = new Headers(res.headers);
	headers.set('x-cfw-tag-deltas', value);
	headers.set('x-cfw-identity', String(site.identityAtStart));
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function withDegradeHeaders(site: SitePhpDurableObject, res: Response): Response {
	let extra: Record<string, string>;
	try {
		extra = degradeHeaders(site.degradation());
	} catch {
		// meters are unreadable before the tables exist; an unmarked response is honest
		return res;
	}
	if (Object.keys(extra).length === 0) return res;
	// a 101 carries no headers a client can read and rewriting one drops the socket
	if (res.status === 101 || res.webSocket) return res;
	const headers = new Headers(res.headers);
	for (const [name, value] of Object.entries(extra)) headers.set(name, value);
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** runs an owner route once the isolate's slot is free; a refusal names the holder by hash only */
async function admitRoute(
	site: SitePhpDurableObject,
	request: Request,
	pathname: string,
	run: () => Promise<Response>
): Promise<Response> {
	const until = Date.now() + (isNavigation(request) ? 0 : holdBudgetMs(site.env));
	for (;;) {
		const admission = await admit(`route:${pathname}`, run, {
			waitMs: admissionWaitMs(site.env),
			owner: site.ctx.id.toString()
		});
		if (admission.admitted) return admission.value;
		if (Date.now() < until) {
			await new Promise<void>((resolve) => setTimeout(resolve, HOLD_POLL_MS));
			continue;
		}
		busyGates.admission += 1;
		if (isNavigation(request))
			return warmingResponse({
				stage: 'rendering',
				retryAfterSeconds: 5,
				request,
				headers: { 'x-cfw-busy': 'admission' }
			});
		return Response.json(
			{
				ok: false,
				error: 'busy',
				how: 'another owner route holds the isolate; retry',
				heldBy: admission.heldBy === undefined ? null : ownerHash(admission.heldBy)
			},
			{
				status: 503,
				headers: {
					'retry-after': admission.waitedMs === 0 ? '2' : '5',
					'x-cfw-busy': 'admission'
				}
			}
		);
	}
}
