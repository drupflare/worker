import { afterEach, describe, expect, it } from 'vitest';
import {
	aheadOf,
	chromeFor,
	chromeOf,
	finishScript,
	keepChrome,
	rememberChrome,
	resetChrome
} from '../../../src/site/progressive';

const PAGE =
	'<html><head><title>A</title><script src="/a.js"></script><meta http-equiv="refresh" content="1"></head>' +
	'<body><nav>bar</nav><main role="main"><h1>secret</h1></main><script>go()</script></body></html>';

const html = (body: string, extra: Record<string, string> = {}) =>
	new Response(body, { headers: { 'content-type': 'text/html; charset=UTF-8', ...extra } });

const navigation = (cookie: string, extra: Record<string, string> = {}) =>
	new Request('https://site.local/serve', {
		headers: {
			cookie,
			'sec-fetch-mode': 'navigate',
			'sec-fetch-dest': 'document',
			...extra
		}
	});

afterEach(resetChrome);

describe('the chrome kept from a page', () => {
	it('empties main, drops scripts and leaves the document open', () => {
		const chrome = chromeOf(PAGE) ?? '';
		expect(chrome).toContain('<nav>bar</nav>');
		expect(chrome).toContain('<main role="main">');
		expect(chrome).not.toContain('secret');
		expect(chrome).not.toContain('<script');
		expect(chrome).not.toContain('http-equiv');
		expect(chrome).not.toMatch(/<\/(body|html)>/);
	});

	it('refuses a page with no main', () => {
		expect(chromeOf('<html><body><div>x</div></body></html>')).toBeUndefined();
	});

	it('is served only to the same session, on a document navigation off /user', () => {
		rememberChrome('SESS=a', PAGE);
		expect(chromeFor(navigation('SESS=a'), '/admin/content', {})).toBeDefined();
		expect(chromeFor(navigation('SESS=b'), '/admin/content', {})).toBeUndefined();
		expect(chromeFor(navigation('SESS=a'), '/user/3/edit', {})).toBeUndefined();
		expect(
			chromeFor(navigation('SESS=a'), '/admin/content', { PROGRESSIVE: '0' })
		).toBeUndefined();
		for (const path of [
			'/jsonapi/node/article',
			'/system/files/a',
			'/x/report.csv',
			'/a?_format=json'
		]) {
			expect(chromeFor(navigation('SESS=a'), path, {})).toBeUndefined();
		}
		const posted = new Request(navigation('SESS=a'), { method: 'POST' });
		expect(chromeFor(posted, '/admin/content', {})).toBeUndefined();
		const fetched = navigation('SESS=a', { 'sec-fetch-mode': 'cors' });
		expect(chromeFor(fetched, '/admin/content', {})).toBeUndefined();
	});

	it('is not kept from a reply under a content security policy', async () => {
		const held: Promise<unknown>[] = [];
		const reply = new Response(PAGE, {
			headers: {
				'content-type': 'text/html',
				'content-security-policy': "default-src 'self'"
			}
		});
		keepChrome({ request: navigation('SESS=a'), defer: (w) => void held.push(w) }, reply);
		await Promise.all(held);
		expect(chromeFor(navigation('SESS=a'), '/', {})).toBeUndefined();
	});
});

describe('streaming ahead of a slow reply', () => {
	const chrome = chromeOf(PAGE) as string;

	it('returns a reply that arrived in time untouched', async () => {
		const res = new Response('done', { status: 201 });
		expect(await aheadOf(Promise.resolve(res), chrome, () => undefined, '/a', 1_000)).toBe(res);
	});

	it('streams the chrome, then the page as a script that replaces it', async () => {
		const held: Promise<unknown>[] = [];
		const late = new Promise<Response>((resolve) =>
			setTimeout(() => resolve(html('<p></script>real</p>')), 20)
		);
		const res = await aheadOf(late, chrome, (w) => void held.push(w), '/a', 1);
		const body = await res.text();
		await Promise.all(held);
		expect(res.headers.get('x-cfw-progressive')).toBe('1');
		expect(body.startsWith(chrome)).toBe(true);
		expect(body).toContain('document.write("\\u003cp>\\u003c/script>real');
		expect(body.split('</script>').length).toBe(2);
	});

	it('follows a redirect instead of writing it', async () => {
		const res = new Response(null, { status: 303, headers: { location: '/node/1' } });
		expect(await finishScript(res, '/a')).toContain('location.replace("/node/1")');
	});

	it('never follows a script URL', async () => {
		const res = new Response(null, {
			status: 303,
			headers: { location: 'javascript:alert(1)' }
		});
		expect(await finishScript(res, '/a')).not.toContain('javascript:');
	});

	it('reloads rather than writes anything that is not a plain page, and stops streaming it', async () => {
		const replies = [
			new Response('{"t":"<img src=x onerror=alert(1)>"}', {
				headers: { 'content-type': 'application/vnd.api+json' }
			}),
			html('<b>file</b>', { 'content-disposition': 'attachment; filename=a.html' }),
			html('<b>policy</b>', { 'content-security-policy': "default-src 'self'" })
		];
		rememberChrome('SESS=a', PAGE);
		for (const [i, reply] of replies.entries()) {
			const end = await finishScript(reply, `/page-${i}`);
			expect(end).toContain('location.reload()');
			expect(end).not.toContain('document.write');
			expect(chromeFor(navigation('SESS=a'), `/page-${i}`, {})).toBeUndefined();
		}
	});
});
