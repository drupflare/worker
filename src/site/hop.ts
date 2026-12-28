import {
	FRESH_FIRST_RETRY_HEADER,
	FRESH_FIRST_RETRY_VALUE,
	isFreshFirstAbort,
	KILL_HEADER,
	KILL_PATH
} from '../do/fresh/first';
import { GROWTH_REFUSED_HEADER, ROLLED_BACK_HEADER } from '../do/growth/cap';
import {
	EFFECTS_HEADER,
	GROWTH_RETRY_BODY_MAX_BYTES,
	GROWTH_RETRY_VALUE,
	growthRetryEnabled
} from '../do/growth/retry';
import { ATTEMPT_HEADER } from '../ops/attempt';
import { ABSORBED_HEADER } from '../ops/cold/encounter';
import { AUTH_REQUEST_HEADER } from '../ops/meters/auth-budget';
import { classifyLimit } from '../ops/meters/platform-limits';
import { refusedStale, shouldFailover, writeFenceFrom } from '../ops/replica/routing';
import { siteStubOptions } from '../ops/site/id';
import { errorMessage } from '../util/errors';
import { objectResetPage, resetRecovery, writesOnGet } from './guards';
import { drainAbsorbed } from './memos';
import { DO_ROUTE } from './routes';
import type { AuthState, FrontContext, Hop } from './types';

/** the request the object receives, with its buffered body and attempt id */
export interface HopRequest {
	innerRequest: Request;
	buffered?: ArrayBuffer;
	attempt?: string;
}

/** builds the object request: the inner route, a buffered body and the front worker's headers */
export async function buildHop(f: FrontContext, auth: AuthState): Promise<HopRequest> {
	const { request, url, site, serving, laneOf } = f;
	const { personalised, authenticated } = auth;
	// the object's routes are double-underscored so they cannot collide with a Drupal path
	const inner = new URL(request.url);
	// every route has a DO_ROUTE entry except `/fillwindow`, which returned above
	inner.pathname = DO_ROUTE[url.pathname] as string;
	// the resolved name overwrites the caller's: the object keys its identity and R2 mirror on it
	inner.searchParams.set('site', site);
	// Cloudflare builds the consent redirect URL, so it cannot carry `?action=`
	if (url.pathname === '/setup/cf/callback') inner.searchParams.set('action', 'callback');

	// awaited, never raced against a timer (a render is one synchronous `php._run()`; a 1 ms
	// timer lost to a 119 ms `stub.fetch()`); buffered, since workerd throws if a POST goes unread
	const buffered =
		request.method === 'GET' || request.method === 'HEAD'
			? undefined
			: await request.arrayBuffer();
	// `redirect: 'manual'` (a followed post-submit 3xx hit the object's 404 after the write);
	// wrapped, not spread (a `Request`'s members live on the prototype, so a spread drops cookies)
	const innerRequest = new Request(
		buffered === undefined
			? new Request(inner, request)
			: new Request(inner, {
					method: request.method,
					headers: request.headers,
					body: buffered
				}),
		{ redirect: 'manual' }
	);
	// cleared first: inbound headers are copied, so a client could forge this worker's decisions
	innerRequest.headers.delete(AUTH_REQUEST_HEADER);
	innerRequest.headers.delete(ABSORBED_HEADER);
	innerRequest.headers.delete(ATTEMPT_HEADER);
	// only the front worker's own repeat after an abort may carry this
	innerRequest.headers.delete(FRESH_FIRST_RETRY_HEADER);
	// a client must not be able to push a site onto the slow interpreter
	innerRequest.headers.delete(KILL_HEADER);
	// a lane forwards its writes elsewhere, so only the primary's serve route may be repeated
	const attempt =
		buffered !== undefined && inner.pathname === '/__serve' && laneOf().role !== 'replica'
			? crypto.randomUUID()
			: undefined;
	if (attempt !== undefined) innerRequest.headers.set(ATTEMPT_HEADER, attempt);
	// the count rides on a hop already paid for
	const absorbed = drainAbsorbed(site, serving);
	if (absorbed > 0) innerRequest.headers.set(ABSORBED_HEADER, String(absorbed));
	if (personalised) {
		// the object charges the allowance and reports the counter on this same response
		innerRequest.headers.set(AUTH_REQUEST_HEADER, '1');
	} else if (authenticated) {
		// stale mode: strip the session so the object answers the anonymous page (a cookie would
		// spend the very budget that has run out)
		innerRequest.headers.delete('cookie');
		innerRequest.headers.delete('authorization');
	}
	// a read after this session's own write asks a lane for that write (a lane behind it refuses STALE)
	const required = writeFenceFrom(request.headers.get('cookie'));
	if (required !== undefined && (request.method === 'GET' || request.method === 'HEAD')) {
		innerRequest.headers.set('x-cfw-require-generation', String(required));
	}
	return { innerRequest, buffered, attempt };
}

/** sends the request to the object, retrying a reset once and handing a refusing lane to primary */
export async function sendHop(f: FrontContext, hop: HopRequest): Promise<Response | Hop> {
	const { env, site, laneOf, stubOf } = f;
	const { innerRequest, buffered, attempt } = hop;
	// a GET that runs cron is retried only with an attempt id, and a GET has none
	const writes = writesOnGet(f.visitorPath);
	const recovery = (e: unknown) =>
		resetRecovery(e, innerRequest.method, attempt !== undefined, writes);
	const resetPage = (error?: unknown) => {
		if (error === undefined) return objectResetPage(innerRequest, writes);
		console.warn('object reset:', error instanceof Error ? error.message : String(error));
		return objectResetPage(innerRequest, writes, classifyLimit(error));
	};
	// built before the send (a refusing replica consumes the request); a body is rebuilt from
	// `buffered`, never cloned: an unread tee never releases and a forwarded POST hung forever
	const retryOnPrimary =
		laneOf().role !== 'replica'
			? undefined
			: buffered === undefined
				? innerRequest.clone()
				: new Request(innerRequest.url, {
						method: innerRequest.method,
						headers: innerRequest.headers,
						body: buffered,
						redirect: 'manual'
					});
	let res: Response;
	let retriedReset = false;
	let retriedAbort = false;
	const rebuilt = () =>
		buffered === undefined
			? new Request(innerRequest)
			: new Request(innerRequest.url, {
					method: innerRequest.method,
					headers: innerRequest.headers,
					body: buffered,
					redirect: 'manual'
				});
	try {
		res = await stubOf().fetch(innerRequest);
	} catch (e) {
		// a reset object throws out of the hop, and uncaught that is the visitor's 1101; the
		// object's own abort for a fresh-first route is repeated for any method, because it
		// aborts before anything has run
		const aborted = isFreshFirstAbort(e);
		// both mean a run too big for one turn; a storage fault of the platform's own does not
		const killed =
			!aborted &&
			(classifyLimit(e) === 'memory-limit' ||
				/storage operation exceeded timeout/i.test(errorMessage(e)));
		if (!aborted && recovery(e) !== 'retry') {
			if (killed) {
				f.forgetStub();
				// best effort; the visitor's answer does not depend on it
				await stubOf()
					.fetch(`https://do.local${KILL_PATH}`)
					.catch(() => undefined);
			}
			return resetPage(e);
		}
		f.forgetStub();
		retriedReset = true;
		try {
			const again = rebuilt();
			if (killed) again.headers.set(KILL_HEADER, '1');
			if (aborted) again.headers.set(FRESH_FIRST_RETRY_HEADER, FRESH_FIRST_RETRY_VALUE);
			res = await stubOf().fetch(again);
		} catch (second) {
			return resetPage(second);
		}
		if (aborted) retriedAbort = true;
	}
	// the repeat found its first try had started, so it may have been saved
	if (res.headers.get(ATTEMPT_HEADER) === 'started') return resetPage();
	// a refused grow already dropped the interpreter, so a safe method meets a fresh one
	const safeMethod = innerRequest.method === 'GET' || innerRequest.method === 'HEAD';
	// any method repeats only when the object proves nothing was saved and nothing left it, and the
	// body is one buffer small enough to replay
	const provenClean =
		res.headers.get(ROLLED_BACK_HEADER) === 'all' && res.headers.get(EFFECTS_HEADER) === 'none';
	const replayable = buffered !== undefined && buffered.byteLength <= GROWTH_RETRY_BODY_MAX_BYTES;
	if (
		!retriedReset &&
		res.headers.get(GROWTH_REFUSED_HEADER) === '1' &&
		!writes &&
		(safeMethod || (provenClean && replayable && growthRetryEnabled(f.env)))
	) {
		try {
			const repeat = rebuilt();
			// the repeat carries the header only this worker can set, which gives the object the
			// fresh-attempt allowance, and a new attempt id: the first one was marked before it ran
			repeat.headers.set(FRESH_FIRST_RETRY_HEADER, GROWTH_RETRY_VALUE);
			if (!safeMethod) repeat.headers.set(ATTEMPT_HEADER, crypto.randomUUID());
			const again = await stubOf().fetch(repeat);
			res = new Response(again.body, again);
		} catch (e) {
			return resetPage(e);
		}
		res.headers.set('x-cfw-retried', 'growth');
	}
	if (retriedReset) {
		res = new Response(res.body, res);
		res.headers.set(FRESH_FIRST_RETRY_HEADER, retriedAbort ? FRESH_FIRST_RETRY_VALUE : 'reset');
	}
	// the lane that handed back, so the header names the object that answered, not the routed one
	let failedOverFrom: number | undefined;
	// why it handed back (the retry discards the lane's response; only this names the refusal)
	let failoverReason: string | undefined;
	// a STALE refusal comes before the lane runs anything, so the primary's retry cannot repeat a write
	const stale = refusedStale(res);
	if (retryOnPrimary !== undefined && (stale || shouldFailover(res))) {
		failedOverFrom = laneOf().lane;
		failoverReason = stale ? 'stale' : (res.headers.get('x-cfw-requires-primary') ?? undefined);
		// safety is the replica's `x-cfw-retry-safe` (`didMutate()`), never the status alone
		const primary = () => env.SITE.get(env.SITE.idFromName(site), siteStubOptions(env));
		try {
			res = await primary().fetch(retryOnPrimary);
		} catch (e) {
			// the primary can reset for memory too; this hop gets its own one retry
			if (recovery(e) !== 'retry') return resetPage(e);
			try {
				res = await primary().fetch(rebuilt());
			} catch (second) {
				return resetPage(second);
			}
			if (res.headers.get(ATTEMPT_HEADER) === 'started') return resetPage();
			res = new Response(res.body, res);
			res.headers.set('x-cfw-retried', 'reset');
		}
	}
	return { res, failedOverFrom, failoverReason };
}
