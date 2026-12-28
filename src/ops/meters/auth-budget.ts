/**
 * Session and authorization detection for a request, the per-CMS cookie classifier, and the daily
 * meter constants that the sweep and the paged image budget size against.
 *
 * @module
 */
import type { Cms } from '../../util/cms';

/**
 * `FREE_QUOTAS` daily rows, copied from `free-envelope.ts` (importing it drags a CLI into the
 * Worker); `auth-budget.spec.ts` pins it and {@link ROWS_PER_AUTH_RENDER} to the script.
 */
export const DAILY_ROWS_QUOTA = 100_000;

/**
 * `ROWS_PER_FILL.realRender` on `MEMORY_CACHE_BINS=none`, what an authenticated view costs (2 at
 * the shipping default).
 */
export const ROWS_PER_AUTH_RENDER = 8;

/** `FREE_QUOTAS.doRequestsPerDay`, same quota shape as rows */
export const DAILY_DO_QUOTA = 100_000;

/**
 * Cookie names that mean a session: `SESS` or `SSESS`, then exactly 32 lowercase hex characters
 * (`SessionConfiguration::getUnprefixedName()` always hashes), so `SESSION=` does not match.
 */
export const SESSION_COOKIE_RE = /^S?SESS[0-9a-f]{32}$/;

/**
 * What a cookie name says about its visitor: `session` logs a user in and keys the replica,
 * `personal` ties the page to one visitor without being a login, `neutral` is set on anonymous
 * traffic and changes nothing, `tracking` is an analytics or consent cookie the CMS never reads
 * (a request carrying only these is the anonymous request, and the front worker drops them),
 * `unknown` is a name nobody has classified.
 */
export type CookieKind = 'session' | 'personal' | 'neutral' | 'tracking' | 'unknown';

type CookieRule = { re: RegExp; kind: Exclude<CookieKind, 'unknown'>; why: string };

const MD5 = '[0-9a-f]{32}';

const tracking = (re: RegExp, why: string): CookieRule => ({ re, kind: 'tracking', why });

/**
 * Analytics, advertising and consent cookies a browser sends on every request and WordPress never
 * reads. Names are anchored and bounded, so a look-alike such as `_ga_session_admin` stays unknown.
 * A consent plugin that reads its own cookie on the server is the exception, so only the names its
 * documentation puts in the browser are listed.
 */
const WORDPRESS_TRACKING: readonly CookieRule[] = [
	tracking(/^_ga(?:_[A-Z0-9]{4,24})?$/, 'Google Analytics client and property id'),
	tracking(/^_gid$/, 'Google Analytics daily id'),
	tracking(/^_gat(?:_[A-Za-z0-9_-]{1,40})?$/, 'Google Analytics throttle'),
	tracking(/^_gcl_(?:au|aw|dc|gb|gf|ha)$/, 'Google Ads click id'),
	tracking(/^_gac_[A-Za-z0-9_-]{1,40}$/, 'Google Ads campaign'),
	tracking(/^__utm[a-z]{1,2}$/, 'Google Analytics, classic'),
	tracking(/^_fb[pc]$/, 'Meta pixel'),
	tracking(/^_hj[A-Za-z]{2,40}(?:_\d{1,12})?$/, 'Hotjar'),
	tracking(/^_pk_[a-z]{2,12}(?:\.[A-Za-z0-9]{1,12}){0,2}$/, 'Matomo'),
	tracking(/^mtm_[a-z_]{1,32}$/, 'Matomo Tag Manager'),
	tracking(/^_cl(?:ck|sk)$/, 'Microsoft Clarity'),
	tracking(/^_uet(?:sid|vid)$/, 'Microsoft Advertising'),
	tracking(/^(?:__cf_bm|_cfuvid|cf_clearance)$/, 'set by Cloudflare, never read by WordPress'),
	tracking(/^cookielawinfo-checkbox-[a-z0-9-]{1,40}$/, 'GDPR Cookie Consent category'),
	tracking(
		/^(?:viewed_cookie_policy|wpl_viewed_cookie|CookieLawInfoConsent|cli_user_preference)$/,
		'GDPR Cookie Consent'
	),
	tracking(/^CookieConsent$/, 'Cookiebot'),
	tracking(/^euconsent(?:-v2)?$/, 'IAB consent string'),
	tracking(/^cmplz_[a-z0-9_-]{1,40}$/, 'Complianz'),
	tracking(/^cookieyes-[a-z0-9-]{1,40}$/, 'CookieYes'),
	tracking(/^(?:OptanonConsent|OptanonAlertBoxClosed)$/, 'OneTrust'),
	tracking(/^borlabs-cookie$/, 'Borlabs Cookie'),
	tracking(/^moove_gdpr_popup$/, 'GDPR Cookie Compliance')
];

/**
 * The cookie names each CMS sets. Drupal's neutral names are cookies it sets with no user
 * (`NO_CACHE` bypasses the page cache), never a login.
 */
const COOKIE_RULES: Record<Cms, readonly CookieRule[]> = {
	drupal: [
		{ re: SESSION_COOKIE_RE, kind: 'session', why: 'SESS or SSESS plus 32 hex' },
		{
			re: /^(?:NO_CACHE|Drupal\.visitor\.name|Drupal\.toolbar\.collapsed)$/,
			kind: 'neutral',
			why: 'no user'
		}
	],
	wordpress: [
		{
			re: new RegExp(`^wordpress_${MD5}$`),
			kind: 'session',
			why: 'the login cookie WordPress sets for /wp-admin when the request is not https'
		},
		{
			re: new RegExp(`^wordpress_logged_in_${MD5}$`),
			kind: 'session',
			why: 'the login cookie'
		},
		{
			re: new RegExp(`^wordpress_sec_${MD5}$`),
			kind: 'session',
			why: 'the secure login cookie'
		},
		{ re: new RegExp(`^wordpress_rec_${MD5}$`), kind: 'session', why: 'recovery mode' },
		{ re: /^wp-settings-(?:time-)?\d+$/, kind: 'personal', why: 'set for a logged in user' },
		{
			re: new RegExp(`^comment_author_(?:email_|url_)?${MD5}$`),
			kind: 'personal',
			why: 'a commenter prefill'
		},
		{
			re: new RegExp(`^wp-postpass_${MD5}$`),
			kind: 'personal',
			why: 'a password protected post'
		},
		{ re: /^wordpress_test_cookie$/, kind: 'neutral', why: 'set on the login page for anyone' },
		...WORDPRESS_TRACKING
	],
	joomla: [
		{ re: new RegExp(`^${MD5}$`), kind: 'session', why: 'md5 of the app name' },
		{ re: /^joomla_user_state$/, kind: 'personal', why: 'login marker with no per user value' }
	]
};

/**
 * What a cookie name means on a CMS. A name the CMS table does not hold is `session`, so an unknown
 * CMS never reads as anonymous.
 */
export function cookieKind(name: string, cms: Cms = 'drupal'): CookieKind {
	const rules = COOKIE_RULES[cms];
	if (rules === undefined) return 'session';
	return rules.find(({ re }) => re.test(name))?.kind ?? 'unknown';
}

/** WordPress's `wp-settings` save clock, new on every admin view; it decides nothing on a page */
export const WITNESS_CLOCK = /^wp-settings-time-\d+$/;

/**
 * The part of a `Cookie` header that decides which page a visitor is shown, to identify them by.
 *
 * Analytics and consent cookies are dropped on every CMS: they change between page views, and an
 * identity built from them never matches twice.
 */
export function planWitness(cookieHeader: string | null | undefined, cms: Cms = 'drupal'): string {
	return cookiePairs(cookieHeader)
		.filter(
			([name]) =>
				cookieKind(name, cms) !== 'neutral' &&
				!WITNESS_CLOCK.test(name) &&
				!WORDPRESS_TRACKING.some(({ re }) => re.test(name))
		)
		.map(([name, value]) => `${name}=${value}`)
		.sort()
		.join('; ');
}

function cookiePairs(cookieHeader: string | null | undefined): [string, string][] {
	if (!cookieHeader) return [];
	const out: [string, string][] = [];
	for (const pair of cookieHeader.split(';')) {
		const eq = pair.indexOf('=');
		const name = (eq < 0 ? pair : pair.slice(0, eq)).trim();
		if (name) out.push([name, eq < 0 ? '' : pair.slice(eq + 1).trim()]);
	}
	return out;
}

/**
 * Whether a `Cookie` header carries a session.
 *
 * @param cookieHeader the raw header value, or null when absent
 * @param cms Drupal unless given
 * @returns true when at least one cookie name is session-shaped
 */
export function hasSessionCookie(
	cookieHeader: string | null | undefined,
	cms: Cms = 'drupal'
): boolean {
	return sessionCookieValue(cookieHeader, cms) !== undefined;
}

/**
 * The value of the first session-shaped cookie, or undefined; a replica routing key, hashed and
 * never compared.
 */
export function sessionCookieValue(
	cookieHeader: string | null | undefined,
	cms: Cms = 'drupal'
): string | undefined {
	return cookiePairs(cookieHeader).find(([name]) => cookieKind(name, cms) === 'session')?.[1];
}

/**
 * Whether the shared copy may answer a request with this `Cookie` header.
 *
 * Drupal ignores every cookie that is not a session, as before. Any other CMS skips the shared copy
 * for a cookie it has not classified, until someone has: a personal cookie is a person's page.
 */
export function mayUseSharedCopy(
	cookieHeader: string | null | undefined,
	cms: Cms = 'drupal'
): boolean {
	return cookiePairs(cookieHeader).every(([name]) => {
		const kind = cookieKind(name, cms);
		return (
			kind === 'neutral' || kind === 'tracking' || (kind === 'unknown' && cms === 'drupal')
		);
	});
}

/**
 * Whether a request is authenticated, decided from the request alone so it runs before the DO hop
 * it is meant to save.
 *
 * Drupal: a session cookie or an `Authorization` header. Any other CMS also counts a cookie it
 * classifies `personal` or has not classified, because such a request is per visitor and no shared
 * tier may answer or store it.
 *
 * @param request the inbound request
 * @param cms the CMS the cookie names are read against
 */
export function isAuthenticatedRequest(
	request: {
		headers: { get(name: string): string | null };
	},
	cms: Cms = 'drupal'
): boolean {
	const cookie = request.headers.get('cookie');
	return (
		hasSessionCookie(cookie, cms) ||
		carriesAuthorization(request) ||
		(cms !== 'drupal' && !mayUseSharedCopy(cookie, cms))
	);
}

/**
 * Whether a request presents an `Authorization` header, which a headless site reads in place of a
 * session cookie. The page it answers is per caller, so no shared tier may store or answer it.
 */
export function carriesAuthorization(request: {
	headers: { get(name: string): string | null };
}): boolean {
	return (request.headers.get('authorization') ?? '').trim() !== '';
}

/** what fraction of the daily row budget authenticated traffic may spend, by default */
export const DEFAULT_AUTH_ROWS_FRACTION = 0.25;

/** floor on the fraction; 0 would remove authenticated traffic entirely */
export const MIN_AUTH_ROWS_FRACTION = 0.05;

/** the UTC day key the meters reset on; the quotas reset at midnight UTC */
export function utcDayKey(now: number = Date.now()): string {
	return new Date(now).toISOString().slice(0, 10);
}

/** seconds until the next midnight UTC, which is when every daily quota refills */
export function secondsUntilUtcReset(now = Date.now()): number {
	const next = Date.UTC(
		new Date(now).getUTCFullYear(),
		new Date(now).getUTCMonth(),
		new Date(now).getUTCDate() + 1
	);
	return Math.max(1, Math.ceil((next - now) / 1000));
}

// #region the headers the Worker and the object share
/** set by the Worker on a `/__serve` hop that carries an authenticated request */
export const AUTH_REQUEST_HEADER = 'x-cfw-auth';

/** set by the Worker on the response it returns, so a measurement can see the request was authenticated */
export const AUTH_MODE_HEADER = 'x-cfw-auth-mode';

/**
 * The role set a render was for, sorted and comma-joined. Object to front worker only; never read
 * off an inbound request, so a client cannot present one.
 */
export const ROLES_HEADER = 'x-cfw-roles';
// #endregion
