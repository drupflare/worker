import { describe, expect, it } from 'vitest';
import { FREE_QUOTAS, ROWS_PER_FILL } from '../../scripts/measure/free-envelope';
import {
	DAILY_DO_QUOTA,
	DAILY_ROWS_QUOTA,
	ROWS_PER_AUTH_RENDER,
	SESSION_COOKIE_RE,
	cookieKind,
	hasSessionCookie,
	isAuthenticatedRequest,
	mayUseSharedCopy,
	planWitness,
	secondsUntilUtcReset,
	sessionCookieValue,
	utcDayKey
} from '../../src/ops/meters/auth-budget';
import { frontText, sourceOf } from '../helpers/source-raw';

/**
 * Authenticated-request detection, the cookie classifier, and the meter constants.
 *
 * Every number here is checked against `scripts/measure/free-envelope.ts` rather than restated,
 * which is what the first describe covers: the module copies two measured constants to keep a CLI
 * script out of the Worker bundle, and a copied measured number is exactly the drift this project
 * has been bitten by twice.
 */

describe('who a plan is for', () => {
	const session = `SESS${'a'.repeat(32)}=one`;

	it('is the same visitor when only analytics and consent cookies changed', () => {
		const first = `_ga=GA1.1.1.1; _ga_ABC123XYZ9=GS1.1.100.1.0.100; ${session}; __cf_bm=x`;
		const second = `${session}; _ga=GA1.1.1.1; _ga_ABC123XYZ9=GS1.1.100.2.1.160; CookieConsent=y`;
		for (const cms of ['drupal', 'wordpress', 'joomla'] as const) {
			expect(planWitness(first, cms)).toBe(planWitness(second, cms));
		}
	});

	it('is one visitor while WordPress moves its settings clock', () => {
		const at = (time: number) => `${session}; wp-settings-time-1=${time}`;
		expect(planWitness(at(1), 'wordpress')).toBe(planWitness(at(2), 'wordpress'));
		expect(planWitness(`${session}; wp-settings-1=mfold%3Df`, 'wordpress')).not.toBe(
			planWitness(session, 'wordpress')
		);
	});

	it('is another visitor on another session, and keeps cookies it cannot classify', () => {
		expect(planWitness(session)).not.toBe(planWitness(`SESS${'a'.repeat(32)}=two`));
		expect(planWitness(`${session}; theme=dark`)).not.toBe(planWitness(session));
	});
});

describe('the constants are pinned to the envelope script, not restated', () => {
	it('matches the daily rows quota', () => {
		expect(DAILY_ROWS_QUOTA).toBe(FREE_QUOTAS.rowsWrittenPerDay);
	});

	it('matches the daily DO quota', () => {
		expect(DAILY_DO_QUOTA).toBe(FREE_QUOTAS.doRequestsPerDay);
	});

	it('prices an authenticated view as a realRender, not a warm reassemble', () => {
		// an authenticated view empties both bins for that user, so it is the render figure. Pricing
		// it as warmReassemble (2) would overstate the allowance six-fold
		expect(ROWS_PER_AUTH_RENDER).toBe(ROWS_PER_FILL.realRender);
		expect(ROWS_PER_AUTH_RENDER).not.toBe(ROWS_PER_FILL.warmReassemble);
	});

	it('is the 8 the audit measured, not the retired flat 17', () => {
		// 13 until the serve tables became WITHOUT ROWID and a fill stopped paying an index row, 9
		// until the audit harness stopped charging its own DELETE to the class;
		// `tests/integration/rows/per-fill-audit.spec.ts` is what re-measures it
		expect(ROWS_PER_AUTH_RENDER).toBe(8);
	});
});

describe('session detection', () => {
	it.each([
		['SESS0123456789abcdef0123456789abcdef=x', 'http session'],
		['SSESS0123456789abcdef0123456789abcdef=x', 'https session'],
		['foo=1; SSESS0123456789abcdef0123456789abcdef=x; bar=2', 'among other cookies'],
		[' SSESS0123456789abcdef0123456789abcdef=x ', 'with surrounding whitespace']
	])('detects %s (%s)', (cookie) => {
		expect(hasSessionCookie(cookie)).toBe(true);
	});

	it.each([
		[null, 'no header'],
		[undefined, 'undefined'],
		['', 'empty'],
		['foo=1; bar=2', 'unrelated cookies'],
		['NO_CACHE=1', 'the page-cache bypass, which is set for anonymous users too'],
		['Drupal.visitor.name=bob', 'a visitor cookie, which is not a login'],
		['SESSION=x', "another framework's session cookie, which is NOT Drupal's shape"],
		['XSESS0123456789abcdef0123456789abcdef=x', 'a prefix that does not begin the name'],
		['SESSshort=x', 'a suffix that is not 32 hex characters'],
		['SESS0123456789ABCDEF0123456789ABCDEF=x', 'uppercase hex; PHP hashes lowercase'],
		['SESS0123456789abcdef0123456789abcdefff=x', '34 hex characters, so not substr(...,0,32)']
	])('does not detect %s (%s)', (cookie, why) => {
		// both columns are declared: vitest types the callback against every column, and taking
		// only the first is a tsc error. Using `why` as the assertion label is the better shape
		// anyway -- a failure then says WHICH cookie shape regressed.
		expect(hasSessionCookie(cookie as string | null | undefined), why).toBe(false);
	});

	it('reads the cookie off a request', () => {
		const authed = new Request('https://x/', {
			headers: { cookie: 'SSESS0123456789abcdef0123456789abcdef=x' }
		});
		expect(isAuthenticatedRequest(authed)).toBe(true);
		expect(isAuthenticatedRequest(new Request('https://x/'))).toBe(false);
	});

	it('is exactly 32 lowercase hex, which is what the source produces in every branch', () => {
		// `getUnprefixedName()` returns substr(hash('sha256', ...), 0, 32) OUTSIDE its if/elseif/else
		// (SessionConfiguration.php:109), so the test-UA and cookie_domain branches hash too. A looser
		// pattern matched `SESSION=` and would have charged every such request as authenticated
		expect(SESSION_COOKIE_RE.source).toContain('[0-9a-f]{32}');
		expect(hasSessionCookie('SSESS' + 'a'.repeat(32) + '=x')).toBe(true);
		expect(hasSessionCookie('SSESS' + 'a'.repeat(31) + '=x')).toBe(false);
	});

	/**
	 * BOTH PREFIXES AND ONLY THOSE TWO. `SessionConfiguration.php:79` is
	 * `$prefix = $request->isSecure() ? 'SSESS' : 'SESS'`, so a site reached over HTTP and the same
	 * site over HTTPS name their cookie differently -- matching only one would read every request on
	 * the other scheme as anonymous, and serve a logged-in visitor the shared page.
	 */
	it('matches both the secure and the plain prefix, and nothing shaped like them', () => {
		const id = 'a'.repeat(32);
		expect(hasSessionCookie(`SESS${id}=x`)).toBe(true);
		expect(hasSessionCookie(`SSESS${id}=x`)).toBe(true);
		for (const name of [`SSSESS${id}`, `XSESS${id}`, `SES${id}`, `SESS${id.toUpperCase()}`]) {
			expect(hasSessionCookie(`${name}=x`), name).toBe(false);
		}
	});
});

describe('the session classifier is a table per CMS and Drupal is the default', () => {
	// the pair of functions as they stood before the classifier became a table
	const LEGACY_SKIP = new Set(['NO_CACHE', 'Drupal.visitor.name', 'Drupal.toolbar.collapsed']);
	const legacyValue = (header: string | null | undefined): string | undefined => {
		if (!header) return undefined;
		for (const pair of header.split(';')) {
			const eq = pair.indexOf('=');
			const name = (eq < 0 ? pair : pair.slice(0, eq)).trim();
			if (!name || LEGACY_SKIP.has(name)) continue;
			if (/^S?SESS[0-9a-f]{32}$/.test(name)) return eq < 0 ? '' : pair.slice(eq + 1).trim();
		}
		return undefined;
	};
	const h = 'a'.repeat(32);
	const CORPUS: (string | null | undefined)[] = [
		null,
		undefined,
		'',
		';',
		'foo=1; bar=2',
		'NO_CACHE=1',
		'Drupal.visitor.name=bob',
		'Drupal.toolbar.collapsed=1; foo=1',
		'SESSION=x',
		`SESS${h}=x`,
		`SSESS${h}=abc`,
		`foo=1; SSESS${h}=x; bar=2`,
		` SSESS${h}=x `,
		`SSESS${h}`,
		`SESS${h}=; foo=1`,
		`XSESS${h}=x`,
		`SESS${h.toUpperCase()}=x`,
		`SESS${h}ff=x`,
		`NO_CACHE=1; SESS${h}=x`,
		`wordpress_logged_in_${h}=x`,
		`${h}=x`,
		`joomla_user_state=logged_in`,
		`SESS${h}=one; SSESS${'b'.repeat(32)}=two`,
		'a=b=c; SESSshort=x'
	];

	it('gives Drupal the same session answer as the old pair on every header in the corpus', () => {
		expect(CORPUS.length).toBeGreaterThanOrEqual(15);
		for (const header of CORPUS) {
			const want = legacyValue(header);
			expect(sessionCookieValue(header), String(header)).toBe(want);
			expect(sessionCookieValue(header, 'drupal'), String(header)).toBe(want);
			expect(hasSessionCookie(header), String(header)).toBe(want !== undefined);
			expect(hasSessionCookie(header, 'drupal'), String(header)).toBe(want !== undefined);
		}
	});

	it('keeps an unknown cookie on Drupal anonymous, as before', () => {
		for (const header of ['foo=1', 'NO_CACHE=1', 'a=b; c=d', null, '']) {
			expect(mayUseSharedCopy(header), String(header)).toBe(true);
		}
		expect(mayUseSharedCopy(`SESS${h}=x`)).toBe(false);
	});

	// session: logs a user in and keys the replica; personal: tied to a visitor, never shared;
	// neutral: set on anonymous traffic, changes nothing
	it('treats the WordPress login cookies as a session', () => {
		for (const name of [
			`wordpress_${h}`,
			`wordpress_logged_in_${h}`,
			`wordpress_sec_${h}`,
			`wordpress_rec_${h}`
		]) {
			expect(cookieKind(name, 'wordpress'), name).toBe('session');
			expect(hasSessionCookie(`${name}=v`, 'wordpress'), name).toBe(true);
			expect(sessionCookieValue(`a=1; ${name}=v`, 'wordpress'), name).toBe('v');
			expect(mayUseSharedCopy(`${name}=v`, 'wordpress'), name).toBe(false);
		}
	});

	it('treats the WordPress visitor cookies as personal, not a session', () => {
		for (const name of [
			'wp-settings-1',
			'wp-settings-time-1',
			`comment_author_${h}`,
			`comment_author_email_${h}`,
			`comment_author_url_${h}`,
			`wp-postpass_${h}`
		]) {
			expect(cookieKind(name, 'wordpress'), name).toBe('personal');
			expect(hasSessionCookie(`${name}=v`, 'wordpress'), name).toBe(false);
			expect(mayUseSharedCopy(`${name}=v`, 'wordpress'), name).toBe(false);
		}
	});

	it('treats wordpress_test_cookie as neither a session nor a reason to skip the shared copy', () => {
		expect(cookieKind('wordpress_test_cookie', 'wordpress')).toBe('neutral');
		expect(hasSessionCookie('wordpress_test_cookie=WP%20Cookie%20check', 'wordpress')).toBe(
			false
		);
		expect(mayUseSharedCopy('wordpress_test_cookie=WP%20Cookie%20check', 'wordpress')).toBe(
			true
		);
		expect(mayUseSharedCopy(null, 'wordpress')).toBe(true);
		expect(mayUseSharedCopy('', 'wordpress')).toBe(true);
	});

	it('skips the shared copy for a WordPress cookie nobody has classified', () => {
		for (const header of [
			'foo=1',
			`wordpress_logged_in_short=x`,
			`SESS${h}=x`,
			'wordpress_test_cookie=1; foo=1',
			'wp-settings-=x',
			'wp-settings-1x=x',
			`wordpress_sec_${h.toUpperCase()}=x`
		]) {
			expect(mayUseSharedCopy(header, 'wordpress'), header).toBe(false);
		}
		expect(hasSessionCookie('foo=1', 'wordpress')).toBe(false);
	});

	it('treats a Joomla cookie named by 32 lowercase hex as a session', () => {
		expect(cookieKind(h, 'joomla')).toBe('session');
		expect(hasSessionCookie(`x=1; ${h}=v`, 'joomla')).toBe(true);
		expect(sessionCookieValue(`${h}=v`, 'joomla')).toBe('v');
		expect(mayUseSharedCopy(`${h}=v`, 'joomla')).toBe(false);
		expect(hasSessionCookie(`${'a'.repeat(31)}=v`, 'joomla')).toBe(false);
		expect(hasSessionCookie(`${'A'.repeat(32)}=v`, 'joomla')).toBe(false);
		expect(hasSessionCookie(`${'a'.repeat(33)}=v`, 'joomla')).toBe(false);
	});

	it('treats joomla_user_state as a login marker, not a session', () => {
		expect(cookieKind('joomla_user_state', 'joomla')).toBe('personal');
		expect(hasSessionCookie('joomla_user_state=logged_in', 'joomla')).toBe(false);
		expect(mayUseSharedCopy('joomla_user_state=logged_in', 'joomla')).toBe(false);
	});

	it('skips the shared copy for any other Joomla cookie, and serves a request with none', () => {
		for (const header of ['foo=1', 'NO_CACHE=1', `SESS${h}=x`, 'a=1; b=2']) {
			expect(mayUseSharedCopy(header, 'joomla'), header).toBe(false);
		}
		expect(mayUseSharedCopy(null, 'joomla')).toBe(true);
		expect(mayUseSharedCopy('', 'joomla')).toBe(true);
		expect(mayUseSharedCopy(' ; ', 'joomla')).toBe(true);
	});

	it('treats every cookie as a session for a CMS name the table does not hold', () => {
		expect(hasSessionCookie('foo=1', 'plone' as never)).toBe(true);
		expect(mayUseSharedCopy('foo=1', 'plone' as never)).toBe(false);
		expect(hasSessionCookie(null, 'plone' as never)).toBe(false);
	});
});

describe('utcDayKey: the quotas reset at midnight UTC', () => {
	const noon = Date.UTC(2026, 7, 13, 12, 0, 0);

	it('names the day the way the quotas reset', () => {
		expect(utcDayKey(noon)).toBe('2026-08-13');
		// 23:59 UTC is still the same day; the boundary is midnight UTC, not local
		expect(utcDayKey(Date.UTC(2026, 7, 13, 23, 59, 59))).toBe('2026-08-13');
		expect(utcDayKey(Date.UTC(2026, 7, 14, 0, 0, 0))).toBe('2026-08-14');
	});
});

describe('secondsUntilUtcReset', () => {
	it('counts to the next midnight UTC', () => {
		expect(secondsUntilUtcReset(Date.UTC(2026, 7, 13, 23, 59, 0))).toBe(60);
		expect(secondsUntilUtcReset(Date.UTC(2026, 7, 13, 0, 0, 0))).toBe(86_400);
	});

	it('never answers zero, because Retry-After: 0 means retry immediately', () => {
		expect(secondsUntilUtcReset(Date.UTC(2026, 7, 13, 23, 59, 59, 999))).toBeGreaterThan(0);
	});
});

describe('the wiring in the front worker', () => {
	const frontSource = frontText();

	/**
	 * SOURCE ASSERTIONS, and the same bracket `runtime/route-gate.spec.ts` uses for the same stated
	 * reason: the decision sits in the Worker's `fetch`, ahead of any binding, so what a running
	 * request cannot show is the ORDER two things happened in.
	 *
	 * **THE REFUSALS THEMSELVES ARE DRIVEN NOW.** This block used to say driving `site.ts` was
	 * blocked outright, and on that reasoning both rungs that keep a site from going dark were
	 * asserted by regex and executed by nothing. `SELF` reaches the whole front worker in the
	 * workers lane; `tests/integration/rows/auth-budget-serve.spec.ts` drives a spent GET and a spent
	 * POST and reads the answer.
	 *
	 * What these pin is ORDERING and STRUCTURE, which are the two things that break silently. Every
	 * assertion is whitespace-tolerant, because a source assertion in this repo already broke once on
	 * prettier changing quote style.
	 */

	it('decides authenticated-ness BEFORE the DO hop', () => {
		// after the hop the DO request is already spent, so the reservation would buy nothing
		const front = sourceOf('src/site.ts');
		const decidedAt = front.indexOf('decideAllowance(f');
		const hopAt = front.indexOf('sendHop(f');
		expect(decidedAt).toBeGreaterThan(-1);
		expect(hopAt).toBeGreaterThan(-1);
		expect(decidedAt).toBeLessThan(hopAt);
		expect(sourceOf('src/site/allowance.ts')).toContain('isAuthenticatedRequest(request,');
		// `stubOf()`, because the stub is built lazily now: the tier answering 82% of traffic
		// returns without a Durable Object stub ever being constructed
		expect(sourceOf('src/site/hop.ts')).toContain('await stubOf().fetch(innerRequest)');
	});

	it('keeps a personalised request out of every shared read tier', () => {
		// edgeWanted gates both the edge cache and the KV tier, so one guard covers both reads
		expect(/edgeWanted\s*=\s*serving[\s\S]{0,120}!personalised/.test(frontSource)).toBe(true);
	});

	it('refuses to STORE a personalised page in the edge cache, structurally', () => {
		// two independent signals: the request was authenticated, and the response is per-user
		const edgeCache = sourceOf('src/site/edge/cache.ts');
		expect(/if \(isAuthenticated\) return \w*\(?'skipped:authenticated'/.test(edgeCache)).toBe(
			true
		);
		expect(
			/if \(res\.headers\.has\('set-cookie'\)\) return \w*\(?'skipped:set-cookie'/.test(
				edgeCache
			)
		).toBe(true);
	});

	/**
	 * The edge write is deferred and the refusals are not.
	 *
	 * A refusal handed to `waitUntil` would store the page anyway and answer as though it had not, so
	 * the two must not move together: `putPage` returns the refusal synchronously and returns the
	 * WRITE for the caller to defer.
	 */
	it('keeps every store refusal ahead of the deferred write', () => {
		// `putPage` is the last declaration in its file
		const edgeCache = sourceOf('src/site/edge/cache.ts');
		const body = edgeCache.slice(edgeCache.indexOf('function putPage('));
		const lastRefusal = body.lastIndexOf("'skipped:set-cookie'");
		const write = body.indexOf('cache.put(');
		expect(lastRefusal).toBeGreaterThan(-1);
		expect(write).toBeGreaterThan(lastRefusal);
		// and nothing inside putPage awaits, so the response does not wait on the cache
		expect(/\bawait\b/.test(body)).toBe(false);
	});

	it('refuses to STORE a personalised page in KV too, because that key has no user in it either', () => {
		expect(/serving && personalised[\s\S]{0,200}skipped:authenticated/.test(frontSource)).toBe(
			true
		);
		expect(/serving && res\.headers\.has\('set-cookie'\)/.test(frontSource)).toBe(true);
	});

	it('marks a personalised response uncacheable by anything downstream', () => {
		expect(/if \(authenticated\)[\s\S]{0,320}private, no-store/.test(frontSource)).toBe(true);
	});

	it('reports the mode on the response, so a measurement can see the request was authenticated', () => {
		expect(frontSource).toContain('AUTH_MODE_HEADER');
	});
});

describe('a request is authenticated by the CMS table it is read against', () => {
	const h = 'a'.repeat(32);
	const asked = (cms: 'drupal' | 'wordpress' | 'joomla', headers: Record<string, string>) =>
		isAuthenticatedRequest(new Request('https://x.test/', { headers }), cms);

	it('treats each WordPress session, personal and unknown cookie as authenticated', () => {
		for (const cookie of [
			`wordpress_${h}=v`,
			`wordpress_logged_in_${h}=v`,
			`wordpress_sec_${h}=v`,
			`wordpress_rec_${h}=v`,
			`wp-postpass_${h}=v`,
			`comment_author_${h}=v`,
			`comment_author_email_${h}=v`,
			'wp-settings-1=v',
			'wp-settings-time-1=v',
			'some_plugin_cookie=1',
			`wordpress_test_cookie=1; wp-settings-1=v`
		]) {
			expect(asked('wordpress', { cookie }), cookie).toBe(true);
		}
	});

	it('treats the Authorization header as authenticated on WordPress', () => {
		expect(asked('wordpress', { authorization: 'Basic YWRtaW46cGFzcw==' })).toBe(true);
		expect(asked('wordpress', { authorization: '   ' })).toBe(false);
	});

	it('keeps a request with no cookie and the neutral test cookie anonymous on WordPress', () => {
		expect(asked('wordpress', {})).toBe(false);
		expect(asked('wordpress', { cookie: 'wordpress_test_cookie=WP%20Cookie%20check' })).toBe(
			false
		);
	});

	const TRACKING_NAMES = [
		'_ga',
		'_ga_ABC123XYZ9',
		'_gid',
		'_gat',
		'_gat_gtag_UA_1_2',
		'_gcl_au',
		'_gcl_aw',
		'_gac_UA-1-2',
		'__utma',
		'__utmz',
		'_fbp',
		'_fbc',
		'_hjSession_1234567',
		'_hjSessionUser_1234567',
		'_hjid',
		'_hjAbsoluteSessionInProgress',
		'_pk_id.1.1fff',
		'_pk_ses.1.1fff',
		'mtm_consent',
		'_clck',
		'_uetsid',
		'__cf_bm',
		'_cfuvid',
		'cf_clearance',
		'cookielawinfo-checkbox-necessary',
		'viewed_cookie_policy',
		'CookieLawInfoConsent',
		'CookieConsent',
		'euconsent-v2',
		'cmplz_banner-status',
		'cookieyes-consent',
		'OptanonConsent',
		'borlabs-cookie',
		'moove_gdpr_popup'
	];

	it('reads an analytics or consent cookie as anonymous on WordPress, alone or together', () => {
		for (const name of TRACKING_NAMES) {
			expect(cookieKind(name, 'wordpress'), name).toBe('tracking');
			expect(asked('wordpress', { cookie: `${name}=v` }), name).toBe(false);
		}
		expect(asked('wordpress', { cookie: TRACKING_NAMES.map((n) => `${n}=v`).join('; ') })).toBe(
			false
		);
		expect(
			asked('wordpress', { cookie: '_ga=GA1.2.3; wordpress_test_cookie=WP%20Cookie%20check' })
		).toBe(false);
	});

	it('keeps a look-alike name unclassified, and any identity beside a tracking cookie decisive', () => {
		for (const name of [
			'_ga_session_admin',
			'_gid2',
			'_ga.1',
			'x_ga',
			'cmplz',
			'_hj',
			'_pk_'
		]) {
			expect(cookieKind(name, 'wordpress'), name).toBe('unknown');
			expect(asked('wordpress', { cookie: `${name}=v` }), name).toBe(true);
		}
		for (const identity of [
			`wordpress_logged_in_${h}=v`,
			`comment_author_${h}=v`,
			'wp-settings-1=v',
			'plugin_cart=1'
		]) {
			expect(asked('wordpress', { cookie: `_ga=1; ${identity}; _gid=2` }), identity).toBe(
				true
			);
		}
		expect(asked('wordpress', { cookie: '_ga=1', authorization: 'Basic YTpi' })).toBe(true);
	});

	it('does not classify a tracking name on Drupal, which ignores every cookie that is no session', () => {
		expect(cookieKind('_ga', 'drupal')).toBe('unknown');
		expect(cookieKind('_ga', 'joomla')).toBe('unknown');
		expect(asked('drupal', { cookie: '_ga=1' })).toBe(false);
		expect(asked('joomla', { cookie: '_ga=1' })).toBe(true);
	});

	it('leaves Drupal exactly as it was: only a session or an Authorization header', () => {
		expect(asked('drupal', { cookie: `wordpress_logged_in_${h}=v` })).toBe(false);
		expect(asked('drupal', { cookie: 'wp-settings-1=v' })).toBe(false);
		expect(asked('drupal', { cookie: 'foo=1' })).toBe(false);
		expect(asked('drupal', { cookie: `SESS${h}=v` })).toBe(true);
		expect(asked('drupal', { authorization: 'Bearer t' })).toBe(true);
		const bare = new Request('https://x.test/', { headers: { cookie: `SESS${h}=v` } });
		expect(isAuthenticatedRequest(bare)).toBe(true);
		const plain = new Request('https://x.test/', { headers: { cookie: 'foo=1' } });
		expect(isAuthenticatedRequest(plain)).toBe(false);
	});

	it('does not read a Drupal session as a WordPress login, nor the reverse', () => {
		expect(hasSessionCookie(`SESS${h}=v`, 'wordpress')).toBe(false);
		expect(hasSessionCookie(`wordpress_logged_in_${h}=v`)).toBe(false);
	});

	it('passes the CMS from the environment where a request is classified', () => {
		for (const path of ['src/site/allowance.ts', 'src/do/serve.ts', 'src/do/routes/serve.ts']) {
			expect(/isAuthenticatedRequest\(request\)/.test(sourceOf(path)), path).toBe(false);
		}
		expect(sourceOf('src/site/target.ts')).toContain(
			"sessionCookieValue(request.headers.get('cookie'), cmsOf(env)"
		);
	});
});
