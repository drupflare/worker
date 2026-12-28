import { describe, expect, it } from 'vitest';
import {
	claimed,
	FIRST_RUN_KEY,
	needsSetup,
	setupHtml,
	setupResponse
} from '../../../src/ops/setup-page';

/**
 * The page an unclaimed site shows instead of its front page.
 *
 * The interesting half is {@link needsSetup}: it decides for every request on a site nobody has
 * claimed, so being too eager breaks machine clients and being too shy leaves the hole the page
 * exists to close.
 */

const get = (accept = 'text/html,application/xhtml+xml') =>
	new Request('https://site.example/', { headers: { accept } });

describe('when the page applies', () => {
	it('never applies to a site that has been claimed', () => {
		expect(needsSetup(get(), true)).toBe(false);
	});

	it('applies to a browser navigation on a site that has not', () => {
		expect(needsSetup(get(), false)).toBe(true);
	});

	// the page is a signpost for a human; blocking every client would break curl, assets and bots
	// for a state that is meant to last minutes
	it('leaves a non-HTML request alone', () => {
		expect(needsSetup(get('*/*'), false)).toBe(false);
		expect(needsSetup(get('application/json'), false)).toBe(false);
		expect(needsSetup(new Request('https://site.example/'), false)).toBe(false);
	});

	it('leaves a submission alone, so a POST is never answered with a page', () => {
		const post = new Request('https://site.example/', {
			method: 'POST',
			body: 'a=1',
			headers: { accept: 'text/html' }
		});
		expect(needsSetup(post, false)).toBe(false);
	});

	it('applies to HEAD, which is how a browser preflights a navigation', () => {
		const head = new Request('https://site.example/', {
			method: 'HEAD',
			headers: { accept: 'text/html' }
		});
		expect(needsSetup(head, false)).toBe(true);
	});
});

describe('who counts as claimed', () => {
	const unstamped = { env: {}, metaGet: () => null };

	it('holds back on a primary with no stamp', () => {
		expect(claimed(unstamped)).toBe(false);
		expect(claimed({ ...unstamped, isReplica: () => false })).toBe(false);
	});

	it('lets a replica lane through, which never receives the stamp', () => {
		expect(claimed({ ...unstamped, isReplica: () => true })).toBe(true);
	});
});

describe('the page itself', () => {
	const html = setupHtml('https://site.example');

	it('carries the claim action and the terminal equivalent', () => {
		expect(html).toContain('/firstrun');
		expect(html).toContain('curl -X POST "https://site.example/firstrun"');
		expect(html).toContain('Claim This Site');
	});

	// served BEFORE the site can be trusted to render, so a stylesheet or an image would be a
	// request that gets answered with this same page
	it('references nothing external', () => {
		expect(html).not.toMatch(/<(?:link|img|script)[^>]+(?:src|href)="(?:https?:)?\/\//);
	});

	/**
	 * The owner token is issued on every claim and shown once. The page used to navigate to the
	 * login form five seconds after a claim with a chosen password, taking the token with it.
	 */
	it('never navigates away on its own', () => {
		expect(html).not.toContain('location.href =');
		expect(html).not.toContain('location.assign(');
		expect(html).not.toContain('location.replace(');
		expect(html).not.toContain('location.reload(');
		expect(html).not.toContain('window.location');
		expect(html).not.toContain('document.location');
		expect(html).not.toContain('window.open(');
		expect(html).not.toContain('http-equiv="refresh"');
		// a link is always offered, so leaving is the visitor's decision
		expect(html).toContain('Log in as admin');
	});

	it('says the token is shown once and gates leaving on storing it', () => {
		expect(html).toContain('is shown once, on this page, and this site cannot show it again');
		expect(html).toContain('I have stored the owner token');
		expect(html).toContain("login.className = 'off'");
	});

	it('gives every credential a copy control and offers a download', () => {
		expect(html).toContain('navigator.clipboard.writeText(value)');
		expect(html).toContain('Download as Text');
		expect(html).toContain("['Username', 'admin']");
	});

	it('tells a crawler to stay away, in the markup and in the headers', () => {
		expect(html).toContain('name="robots" content="noindex"');
		const res = setupResponse('https://site.example');
		expect(res.headers.get('x-robots-tag')).toBe('noindex');
	});

	/**
	 * 200 rather than 503: the site is not broken and not starting up, it is waiting for its owner,
	 * and a 503 would tell a monitor the deploy failed.
	 */
	it('answers 200, uncacheable, and says why it is here', () => {
		const res = setupResponse('https://site.example');
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('x-cfw-setup')).toBe('required');
		expect(res.headers.get('content-type')).toContain('text/html');
	});

	it('keeps the diagnostic headers a caller passes', () => {
		const res = setupResponse('https://site.example', { 'x-cfw-serve-ms': '4' });
		expect(res.headers.get('x-cfw-serve-ms')).toBe('4');
		expect(res.headers.get('x-cfw-setup')).toBe('required');
	});
});

describe('which sites wait on a claim', () => {
	const site = (cms: string | undefined, stamped: boolean) => ({
		env: cms === undefined ? {} : { CMS: cms },
		metaGet: (key: string) => (stamped && key === FIRST_RUN_KEY ? '1' : null)
	});

	it('holds Drupal and WordPress behind the claim until first_run_at is set', () => {
		for (const cms of [undefined, 'drupal', 'wordpress']) {
			expect(claimed(site(cms, false)), String(cms)).toBe(false);
			expect(claimed(site(cms, true)), String(cms)).toBe(true);
		}
	});

	it('holds Joomla behind the claim, since its baked administrator has no usable password', () => {
		expect(claimed(site('joomla', false))).toBe(false);
		expect(claimed(site('joomla', true))).toBe(true);
	});
});

/**
 * The claim button keeps its page loading while the replay runs. A fresh site answers the claim
 * `503 migrating` once the hold ends, and the page must send it again rather than show an error.
 */
describe('the claim retries while the site is still unpacking', () => {
	const script = /<script>([\s\S]*)<\/script>/.exec(setupHtml('https://site.example'))?.[1] ?? '';
	// the script registers its submit handler at load; a stub element takes that call
	const claimSiteFrom = (fetchStub: typeof fetch) => {
		const document = { getElementById: () => ({ addEventListener: () => {} }) };
		const instantTimer = (resolve: () => void) => resolve();
		return new Function('document', 'fetch', 'setTimeout', `${script}\nreturn claimSite;`)(
			document,
			fetchStub,
			instantTimer
		) as (body: Record<string, string>, onProgress: () => void) => Promise<{ data: unknown }>;
	};
	const refused = (error: string) =>
		Response.json({ ok: false, error }, { status: 503, headers: { 'retry-after': '2' } });

	it('sends the claim again while the answer is migrating, then returns the answer', async () => {
		const answers = [refused('migrating'), refused('migrating'), Response.json({ ok: true })];
		let calls = 0;
		const claim = claimSiteFrom((async () => answers[calls++]) as unknown as typeof fetch);
		const { data } = await claim({ siteName: 'x' }, () => {});
		expect(calls).toBe(3);
		expect(data).toEqual({ ok: true });
	});

	it('does not retry a refusal it does not wait on', async () => {
		let calls = 0;
		const claim = claimSiteFrom((async () => {
			calls += 1;
			return refused('the site is not claimable');
		}) as unknown as typeof fetch);
		const { data } = await claim({}, () => {});
		expect(calls).toBe(1);
		expect(data).toEqual({ ok: false, error: 'the site is not claimable' });
	});
});
