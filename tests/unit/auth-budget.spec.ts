import { describe, expect, it } from 'vitest';
import { FREE_QUOTAS, ROWS_PER_FILL, envelope } from '../../scripts/measure/free-envelope';
import {
	AUTH_ALLOWANCE_HEADER,
	AUTH_DAY_HEADER,
	AUTH_SPENT_HEADER,
	DAILY_DO_QUOTA,
	DAILY_ROWS_QUOTA,
	DEFAULT_AUTH_ROWS_FRACTION,
	DO_REQUESTS_PER_AUTH_RENDER,
	MAX_AUTH_ROWS_FRACTION,
	MIN_AUTH_ROWS_FRACTION,
	ROWS_PER_AUTH_RENDER,
	SESSION_COOKIE_RE,
	authAllowance,
	authSpendHeaders,
	cookieKind,
	decideAuthMode,
	hasSessionCookie,
	isAuthenticatedRequest,
	mayUseSharedCopy,
	parseAuthSpend,
	secondsUntilUtcReset,
	sessionCookieValue,
	spendForToday,
	utcDayKey
} from '../../src/ops/meters/auth-budget';
import { frontText, sourceOf } from '../helpers/source-raw';

/**
 * The authenticated allowance, and the ladder that keeps the site from going dark.
 *
 * Every number here is checked against `scripts/measure/free-envelope.ts` rather than restated,
 * which is what the first describe covers: the module copies two measured constants to keep a CLI
 * script out of the Worker bundle, and a copied measured number is exactly the drift this project
 * has been bitten by twice.
 */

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

describe('authAllowance: the reservation splits the meter', () => {
	it('reserves a quarter of the rows by default', () => {
		const a = authAllowance({ PLAN: 'free' });
		expect(a.fraction).toBe(DEFAULT_AUTH_ROWS_FRACTION);
		expect(a.rowsReserved).toBe(25_000);
		expect(a.rowsForAnonymous).toBe(75_000);
	});

	it('buys 3,125 authenticated views/day at 8 rows each', () => {
		expect(authAllowance({ PLAN: 'free' }).rendersPerDay).toBe(3_125);
	});

	it('is bound by rows rather than DO requests', () => {
		// 25,000 rows / 12 = 2,777; 25,000 DO requests / 1 = 25,000. Rows bind by 9x, which is why
		// the reservation is expressed as a rows fraction
		const a = authAllowance({ PLAN: 'free' });
		expect(a.boundBy).toBe('rows');
		expect(a.doRequestsReserved).toBe(25_000);
	});

	/**
	 * The OTHER branch, which no shipped configuration reaches.
	 *
	 * The quotas are equal and a render is one hop, so `byRows <= byDo` for every integer
	 * rowsPerRender and `'rows'` always wins. Driving it needs a render that costs less than one row,
	 * which is the shape a boot-on-the-alarm retry would produce -- so it is covered rather than
	 * deleted, and this is the test that would fail if someone deleted it as dead.
	 */
	it('reports do when a render costs fewer rows than DO hops', () => {
		const a = authAllowance({ PLAN: 'free', AUTH_ROWS_PER_RENDER: '0.5' });
		expect(a.boundBy).toBe('do');
		expect(a.rendersPerDay).toBe(a.doRequestsReserved);
	});

	// the constants that make the branch above unreachable today, asserted so a change is visible
	it('has equal quotas and one hop per render, which is WHY rows always bind', () => {
		expect(DAILY_DO_QUOTA).toBe(DAILY_ROWS_QUOTA);
		expect(DO_REQUESTS_PER_AUTH_RENDER).toBe(1);
		expect(ROWS_PER_AUTH_RENDER).toBeGreaterThan(DO_REQUESTS_PER_AUTH_RENDER);
	});

	it('leaves the anonymous side above what a 3M-visit month needs', () => {
		// the whole reservation is only safe if what remains still clears the real workload
		const a = authAllowance({ PLAN: 'free' });
		const full = envelope(undefined, { windowed: true });
		// 10,869 until `envelope()` subtracted what keeping the object resident spends, 9,539 until
		// the meter checkpoint stopped being a flat 60 s, 9,685 until the audit harness stopped
		// charging its own DELETE to `realRender` -- which is why this is 10,866 now
		expect(full.regenerationsPerDay).toBe(10_866);
		expect(full.regenerationBoundBy).toBe('rows');
		// rows scale linearly, so the anonymous slice is the same ceiling times the leftover fraction
		const anonymous = Math.floor(
			full.regenerationsPerDay * (a.rowsForAnonymous / DAILY_ROWS_QUOTA)
		);
		expect(anonymous).toBe(8_149);
		// 1,000/day is the need at 3M visits/month and 1% dynamic. It was 8.1x before warming was
		// subtracted; the reservation still clears the workload it exists to protect
		expect(anonymous / 1_000).toBeGreaterThan(5);
	});

	it('clamps a fraction that would delete the protection or the capability', () => {
		expect(authAllowance({ PLAN: 'free', AUTH_ROWS_FRACTION: 0.99 }).fraction).toBe(
			MAX_AUTH_ROWS_FRACTION
		);
		expect(authAllowance({ PLAN: 'free', AUTH_ROWS_FRACTION: 0.001 }).fraction).toBe(
			MIN_AUTH_ROWS_FRACTION
		);
	});

	it('falls back to the default for a fraction that is not a number', () => {
		for (const bad of ['', null, undefined, 'abc', 0, -1]) {
			expect(authAllowance({ PLAN: 'free', AUTH_ROWS_FRACTION: bad as never }).fraction).toBe(
				DEFAULT_AUTH_ROWS_FRACTION
			);
		}
	});

	it('takes a rows-per-render override for a site with a different profile', () => {
		const a = authAllowance({ PLAN: 'free', AUTH_ROWS_PER_RENDER: 25 });
		expect(a.rowsPerRender).toBe(25);
		expect(a.rendersPerDay).toBe(1_000);
	});

	it('does not enforce on paid, where these meters do not bind', () => {
		expect(authAllowance({ PLAN: 'paid' }).enforced).toBe(false);
		expect(authAllowance({ PLAN: 'free' }).enforced).toBe(true);
	});

	it('treats an absent or misspelt plan as free, never as paid', () => {
		// a typo must not silently hand out an unreserved budget
		expect(authAllowance({}).enforced).toBe(true);
		expect(authAllowance({ PLAN: 'PAIDD' }).enforced).toBe(true);
		expect(authAllowance(undefined).enforced).toBe(true);
	});
});

describe('spendForToday: the UTC rollover', () => {
	const noon = Date.UTC(2026, 7, 13, 12, 0, 0);

	it('keeps a record from today', () => {
		expect(spendForToday({ day: '2026-08-13', renders: 40 }, noon)).toEqual({
			day: '2026-08-13',
			renders: 40
		});
	});

	it('discards a record from another day, because the quota has refilled', () => {
		expect(spendForToday({ day: '2026-08-12', renders: 9_999 }, noon)).toEqual({
			day: '2026-08-13',
			renders: 0
		});
	});

	it('treats a missing or malformed record as zero for today', () => {
		expect(spendForToday(undefined, noon).renders).toBe(0);
		expect(spendForToday({ day: '2026-08-13', renders: NaN }, noon).renders).toBe(0);
		expect(spendForToday({ day: '2026-08-13', renders: -5 }, noon).renders).toBe(0);
	});

	it('names the day the way the quotas reset', () => {
		expect(utcDayKey(noon)).toBe('2026-08-13');
		// 23:59 UTC is still the same day; the boundary is midnight UTC, not local
		expect(utcDayKey(Date.UTC(2026, 7, 13, 23, 59, 59))).toBe('2026-08-13');
		expect(utcDayKey(Date.UTC(2026, 7, 14, 0, 0, 0))).toBe('2026-08-14');
	});
});

describe('decideAuthMode: the ladder, and it never goes dark', () => {
	const now = Date.UTC(2026, 7, 13, 12, 0, 0);
	const free = { PLAN: 'free' };
	const get = { method: 'GET' };
	const post = { method: 'POST' };
	// the boundary cases read the allowance rather than restating it, so moving the constant moves
	// the edges with it instead of breaking every case built on the old literal
	const cap = authAllowance(free).rendersPerDay;

	it('renders while inside the allowance', () => {
		const d = decideAuthMode(get, { day: '2026-08-13', renders: 10 }, free, now);
		expect(d.mode).toBe('render');
		expect(d.remaining).toBe(cap - 10);
	});

	it('renders on the very last unit of the allowance', () => {
		const d = decideAuthMode(get, { day: '2026-08-13', renders: cap - 1 }, free, now);
		expect(d.mode).toBe('render');
		expect(d.remaining).toBe(1);
	});

	it('degrades a read to stale exactly at the allowance, not one past it', () => {
		const d = decideAuthMode(get, { day: '2026-08-13', renders: cap }, free, now);
		expect(d.mode).toBe('stale');
		expect(d.remaining).toBe(0);
	});

	it('never answers dark: a spent read is stale, never a refusal', () => {
		for (const method of ['GET', 'HEAD', 'get', 'head']) {
			expect(
				decideAuthMode({ method }, { day: '2026-08-13', renders: 99_999 }, free, now).mode
			).toBe('stale');
		}
	});

	it('refuses a WRITE by name rather than serving a stale page as if it worked', () => {
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			const d = decideAuthMode({ method }, { day: '2026-08-13', renders: 99_999 }, free, now);
			expect(d.mode).toBe('read-only');
			// a stale GET is fine; a stale POST would look like the edit was saved
			expect(d.reason).toContain('writes resume at 00:00 UTC');
		}
	});

	it('names the numbers in the reason, so a header explains itself', () => {
		const over = cap + 223;
		const d = decideAuthMode(get, { day: '2026-08-13', renders: over }, free, now);
		expect(d.reason).toContain(`${over}/${cap}`);
	});

	it('refills after midnight UTC, from the same stale record', () => {
		const spent = { day: '2026-08-13', renders: 99_999 };
		expect(decideAuthMode(get, spent, free, now).mode).toBe('stale');
		const tomorrow = Date.UTC(2026, 7, 14, 0, 0, 1);
		expect(decideAuthMode(get, spent, free, tomorrow).mode).toBe('render');
	});

	it('always renders on paid, whatever the counter says', () => {
		const d = decideAuthMode(
			post,
			{ day: '2026-08-13', renders: 10_000_000 },
			{ PLAN: 'paid' },
			now
		);
		expect(d.mode).toBe('render');
		expect(d.remaining).toBe(Infinity);
		expect(d.reason).toContain('paid');
	});

	it('renders when the counter has never been read, rather than assuming the worst', () => {
		// undefined means "the object has not told us yet". Degrading on that would make the FIRST
		// authenticated request of every isolate stale, which is a worse failure than one over-spend
		expect(decideAuthMode(get, undefined, free, now).mode).toBe('render');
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

describe('the Durable Object contract: one codec, two callers', () => {
	it('round-trips a spend record through headers', () => {
		const allowance = authAllowance({ PLAN: 'free' });
		const spend = { day: '2026-08-13', renders: 42 };
		const headers = new Headers(authSpendHeaders(spend, allowance));
		expect(headers.get(AUTH_SPENT_HEADER)).toBe('42');
		expect(headers.get(AUTH_ALLOWANCE_HEADER)).toBe(String(allowance.rendersPerDay));
		expect(headers.get(AUTH_DAY_HEADER)).toBe('2026-08-13');
		expect(parseAuthSpend(headers)).toEqual(spend);
	});

	it('answers null when the object reported nothing, NOT a fresh budget', () => {
		// "did not say" and "said zero" lead to different decisions; collapsing them is how a missing
		// header reads as an unspent allowance forever
		expect(parseAuthSpend(new Headers())).toBeUndefined();
		expect(parseAuthSpend(new Headers({ [AUTH_DAY_HEADER]: '2026-08-13' }))).toBeUndefined();
		expect(parseAuthSpend(new Headers({ [AUTH_SPENT_HEADER]: '5' }))).toBeUndefined();
	});

	it('rejects a malformed count rather than reading it as zero', () => {
		for (const bad of ['abc', '-1', '']) {
			expect(
				parseAuthSpend(
					new Headers({ [AUTH_DAY_HEADER]: '2026-08-13', [AUTH_SPENT_HEADER]: bad })
				)
			).toBeUndefined();
		}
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

	it('reads the memoised spend before deciding, so degrading costs no DO request', () => {
		const allowance = sourceOf('src/site/allowance.ts');
		const readAt = allowance.indexOf('await readAuthSpend(');
		const decideAt = allowance.indexOf('decideAuthMode(request');
		expect(readAt).toBeGreaterThan(-1);
		expect(readAt).toBeLessThan(decideAt);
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

	it('never goes dark: a spent read falls through as anonymous rather than refusing', () => {
		// stale mode strips the session so the object answers the public page
		expect(frontSource).toContain("innerRequest.headers.delete('cookie')");
	});

	it('refuses a spent WRITE with a retry time rather than a blank page', () => {
		const readOnly = frontSource.slice(
			frontSource.indexOf("if (authMode === 'read-only')"),
			frontSource.indexOf('// in stale mode the request is served as ANONYMOUS')
		);
		expect(readOnly).toContain('status: 503');
		// the quotas refill at midnight UTC, so that is the only correct retry time
		expect(readOnly).toContain('secondsUntilUtcReset(t0)');
		expect(readOnly).toContain('private, no-store');
	});

	it('charges the object only for a render, never for a stale fallthrough', () => {
		const hop = sourceOf('src/site/hop.ts');
		const region = hop.slice(
			hop.indexOf('const innerRequest'),
			hop.indexOf('return { innerRequest, buffered, attempt }')
		);
		expect(/if \(personalised\)[\s\S]{0,240}AUTH_REQUEST_HEADER/.test(region)).toBe(true);
	});

	it('marks a personalised response uncacheable by anything downstream', () => {
		expect(/if \(authenticated\)[\s\S]{0,320}private, no-store/.test(frontSource)).toBe(true);
	});

	it('reports the mode on the response, so a measurement can see which rung it took', () => {
		expect(frontSource).toContain('AUTH_MODE_HEADER');
		expect(frontSource).toContain('AUTH_REASON_HEADER');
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
