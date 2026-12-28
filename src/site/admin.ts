import { ensureFleetTable, fleetSummary, listSites, rolloutProgress } from '../ops/fleet';
import {
	adminSessionCookie,
	clearedAdminCookie,
	clearOwnerFailures,
	noteOwnerFailure,
	ownerFailKey,
	ownerRefusedForNow,
	secureOrigin
} from '../ops/owner/admin-session';
import {
	type HomeStatus,
	LOGIN_PATH,
	LOGOUT_PATH,
	renderHome,
	renderLogin,
	renderShell,
	SURFACE_PREFIX
} from '../ui/admin';
import { cmsOf } from '../util/cms';
import { jsonError } from '../util/reply';
import { settingsRoute } from './deployment';
import type { SiteWorkerEnv } from './types';

/** the paths a sign-in may send the browser back to: the recovery page and each CMS's own admin */
const NEXT_PREFIXES = [SURFACE_PREFIX, '/admin/', '/wp-admin/', '/administrator/'];

/**
 * A `?next=` that can only send the browser back into this site; anything else is discarded
 * (a sign-in page forwarding to an attacker's origin harvests what the operator types next).
 */
function safeNext(value: string | null): string | undefined {
	if (value === null || !NEXT_PREFIXES.some((p) => value.startsWith(p))) return undefined;
	// `//evil.example` and `/\evil.example` are both origin-relative to a browser; whitespace and
	// control characters can split a header or a log line
	if (value.includes('\\') || value.startsWith('//')) return undefined;
	for (const c of value) {
		if (/\s/.test(c) || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) return undefined;
	}
	return value;
}

/** renders the recovery page and the sign-in page; kept out of `fetch` as the only branch that returns HTML */
export async function renderAdmin(
	request: Request,
	url: URL,
	env: SiteWorkerEnv,
	stub: { fetch: (input: RequestInfo | URL) => Promise<Response> },
	ownerToken?: string
): Promise<Response> {
	const html = (body: string, extra?: Record<string, string>, status = 200) =>
		new Response(body, {
			status,
			headers: {
				...extra,
				'content-type': 'text/html; charset=utf-8',
				// an admin page is per-operator and privileged; nothing may store it
				'cache-control': 'private, no-store',
				// `script-src` and `connect-src` are required (`default-src 'none'` blocks every
				// inline handler); no third-party origin anywhere
				'content-security-policy':
					"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
					// the logo is inlined in the page
					"img-src data:; connect-src 'self'; form-action 'self'"
			}
		});

	// #region sign in and out, the two surface paths that take no credential
	const secure = secureOrigin(url);
	/** the object's `/__ownercheck` is the only judge; nothing here compares a token itself */
	if (url.pathname === LOGIN_PATH) {
		const next = safeNext(url.searchParams.get('next'));
		if (request.method !== 'POST') {
			return html(renderLogin(next, undefined));
		}
		const form = new URLSearchParams(await request.text());
		const presented = (form.get('token') ?? '').trim();
		const wanted = safeNext(form.get('next')) ?? SURFACE_PREFIX;
		if (presented === '') {
			return html(renderLogin(wanted, 'Enter the owner token.'), {}, 400);
		}
		// the same failure budget as `ownerCredential()`: `LOGIN_PATH` is public, so unbounded it
		// hit `/__ownercheck` per request (the risk is the object's request meter, not guessing)
		const failKey = ownerFailKey(request);
		const now = Date.now();
		if (ownerRefusedForNow(failKey, now)) {
			return html(renderLogin(wanted, 'Too many attempts. Wait a minute.'), {}, 429);
		}
		const inner = new URL(url);
		inner.pathname = '/__ownercheck';
		inner.search = '';
		const checked = await stub.fetch(
			new Request(inner, { headers: { authorization: `Bearer ${presented}` } })
		);
		if (checked.status !== 200) {
			noteOwnerFailure(failKey, now);
			return html(renderLogin(wanted, 'That is not the owner token for this site.'), {}, 401);
		}
		clearOwnerFailures(failKey);
		return new Response(null, {
			status: 303,
			headers: {
				location: wanted,
				'set-cookie': adminSessionCookie(presented, secure),
				'cache-control': 'no-store'
			}
		});
	}

	if (url.pathname === LOGOUT_PATH) {
		return new Response(null, {
			status: 303,
			headers: {
				location: LOGIN_PATH,
				'set-cookie': clearedAdminCookie(secure),
				'cache-control': 'no-store'
			}
		});
	}
	// #endregion

	// the object is asked as the owner; every page here has a token by now
	const asOwner = (target: URL): Request =>
		new Request(
			target,
			ownerToken === undefined
				? undefined
				: { headers: { authorization: `Bearer ${ownerToken}` } }
		);

	if (url.pathname === '/settings') return await settingsRoute(request, url, env);

	// fleet inventory from D1, no object touched (`?target=<generation>` scores a rollout)
	if (url.pathname === '/fleet') {
		if (!env.FLEET_DB) {
			return jsonError('no FLEET_DB binding, so no inventory exists', 501, {
				how: 'provision the d1_databases binding in wrangler.jsonc; a single site does not need one'
			});
		}
		// the object's write path creates the table, so a bound but unreported database would
		// throw `no such table: cfw_fleet` (a 500 where the answer is "none yet")
		await ensureFleetTable(env.FLEET_DB);
		const sites = await listSites(env.FLEET_DB);
		const target = url.searchParams.get('target');
		return Response.json({
			ok: true,
			...fleetSummary(sites, Date.now()),
			...(target ? { rollout: rolloutProgress(sites, target), target } : {}),
			sitesList: url.searchParams.get('list') === '1' ? sites : undefined
		});
	}

	/** one read for the recovery page; a failed one leaves its line generic rather than failing the page */
	const read = async <T>(pathname: string, search = ''): Promise<T | undefined> => {
		try {
			const inner = new URL(url);
			inner.pathname = pathname;
			inner.search = search;
			const res = await stub.fetch(asOwner(inner));
			return res.ok ? ((await res.json()) as T) : undefined;
		} catch {
			return undefined;
		}
	};
	const [health, updb, git] = await Promise.all([
		read<HomeStatus['health']>('/__health', '?limit=0'),
		read<HomeStatus['updb']>('/__updb'),
		read<{ remotes?: HomeStatus['remotes'] }>('/__git', '?action=list')
	]);
	const remotes = Array.isArray(git?.remotes) ? git.remotes : undefined;
	return html(renderShell(renderHome({ health, updb, remotes }, cmsOf(env))));
}
