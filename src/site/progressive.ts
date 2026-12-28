/**
 * Shows a signed-in visitor their own page chrome while a slow render runs.
 *
 * PHP sends nothing until the whole page is built, so the front worker keeps the toolbar, sidebar
 * and styles of the last page a session was shown, streams them once a navigation has waited
 * {@link PROGRESSIVE_AFTER_MS}, then writes the real page over them. Nothing is requested twice.
 * @module
 */

/** how long a navigation waits for the page before the chrome goes out, in ms */
export const PROGRESSIVE_AFTER_MS = 500;

const CHROME_ENTRIES = 32;
const CHROME_MAX_CHARS = 300_000;
// a login or a password change swaps the session cookie, which a streamed reply cannot carry; files,
// APIs and exports are not pages
const NEVER_STREAMED =
	/^\/(user|jsonapi|api|system|batch)(\/|\?|$)|\.[a-z0-9]{1,8}(\?|$)|[?&]_format=|export|download/i;

const chromes = new Map<string, string>();
/** paths whose reply turned out not to be a page this can write */
const unwritable = new Set<string>();

const WAIT_STYLE =
	'<style>[data-drupal-messages]{display:none}#cfw-wait{padding:2rem;font:1rem sans-serif;opacity:.6}</style>';
const WAIT_MARK = '<div id="cfw-wait" role="status" aria-live="polite">Loading</div>';

/** drops every held chrome; tests use it */
export function resetChrome(): void {
	chromes.clear();
	unwritable.clear();
}

/**
 * The page with its `<main>` emptied and its scripts removed, or undefined when it has no `<main>`.
 *
 * It is left open, without the closing body and html tags, so the rest can be appended.
 */
export function chromeOf(html: string): string | undefined {
	const open = html.indexOf('<main');
	const openEnd = open < 0 ? -1 : html.indexOf('>', open);
	const close = html.lastIndexOf('</main>');
	if (openEnd < 0 || close <= openEnd) return undefined;
	const head = html.slice(0, openEnd + 1);
	const tail = html.slice(close).replace(/<\/(body|html)>/gi, '');
	const chrome = (head + WAIT_STYLE + WAIT_MARK + tail).replace(
		/<script\b[^>]*>[\s\S]*?<\/script>|<meta[^>]+http-equiv[^>]*>/gi,
		''
	);
	return chrome.length > CHROME_MAX_CHARS ? undefined : chrome;
}

/** keeps the chrome of a page this session was just shown */
export function rememberChrome(cookie: string, html: string): void {
	const chrome = chromeOf(html);
	if (chrome === undefined) return;
	chromes.delete(cookie);
	chromes.set(cookie, chrome);
	if (chromes.size > CHROME_ENTRIES) chromes.delete(chromes.keys().next().value as string);
}

/** the chrome to stream for this request, or undefined when it must simply wait */
export function chromeFor(
	request: Request,
	path: string,
	env: { PROGRESSIVE?: string }
): string | undefined {
	// a submitted form stays on screen until its answer arrives, which beats an empty frame
	if (env.PROGRESSIVE === '0' || request.method !== 'GET') return undefined;
	if (request.headers.get('sec-fetch-mode') !== 'navigate') return undefined;
	if (request.headers.get('sec-fetch-dest') !== 'document') return undefined;
	if (NEVER_STREAMED.test(path) || unwritable.has(path)) return undefined;
	return chromes.get(request.headers.get('cookie') ?? '');
}

/** keeps the chrome of a whole page reply; one under a content security policy is never streamed */
export function keepChrome(
	f: { request: Request; defer: (work: Promise<unknown>) => void },
	reply: Response
): void {
	const cookie = f.request.headers.get('cookie') ?? '';
	if (
		cookie === '' ||
		reply.status !== 200 ||
		reply.headers.has('x-cfw-progressive') ||
		reply.headers.has('x-cfw-loading') ||
		reply.headers.has('content-security-policy') ||
		f.request.headers.get('sec-fetch-dest') !== 'document' ||
		!(reply.headers.get('content-type') ?? '').includes('text/html')
	) {
		return;
	}
	f.defer(
		reply
			.clone()
			.text()
			.then((html) => rememberChrome(cookie, html))
			.catch(() => undefined)
	);
}

/** script-safe: nothing in the string can close the element it is written into */
function literal(value: string): string {
	return JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');
}

/** whether a reply is a page that may be parsed as one under this origin */
function writable(res: Response): boolean {
	return (
		/^\s*text\/html\b/i.test(res.headers.get('content-type') ?? '') &&
		!/^\s*attachment/i.test(res.headers.get('content-disposition') ?? '') &&
		!res.headers.has('content-security-policy') &&
		!res.headers.has('content-security-policy-report-only')
	);
}

/**
 * What turns the streamed chrome into the answer the object finally gave.
 *
 * Only an HTML page is written. Anything else (JSON, text, a file) would run as markup under this
 * origin, so the browser asks again and the path is not streamed from then on.
 */
export async function finishScript(res: Response, path: string): Promise<string> {
	const location = res.headers.get('location');
	let act: string;
	if (res.status >= 300 && res.status < 400 && location !== null) {
		// `location.replace` runs a `javascript:` URL, which a real redirect would not
		act = /^(https?:\/\/|\/|\?)/i.test(location)
			? `location.replace(${literal(location)})`
			: 'location.reload()';
	} else if (writable(res)) {
		act = `document.open();document.write(${literal(await res.text())});document.close()`;
	} else {
		if (unwritable.size > 256) unwritable.clear();
		unwritable.add(path);
		act = 'location.reload()';
	}
	// after the parser is done, so `document.open()` replaces the document
	return `<script>addEventListener('DOMContentLoaded',function(){setTimeout(function(){${act}})})</script></body></html>`;
}

/**
 * The pending reply, or the chrome streamed ahead of it when it has not arrived in time.
 *
 * The reply's status, redirect and body still arrive; only its headers are replaced, and
 * {@link finishScript} writes nothing but a plain HTML page.
 */
export async function aheadOf(
	pending: Promise<Response>,
	chrome: string,
	defer: (work: Promise<unknown>) => void,
	path: string,
	afterMs = PROGRESSIVE_AFTER_MS
): Promise<Response> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const first = await Promise.race([
		pending,
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), afterMs);
		})
	]);
	clearTimeout(timer);
	if (first) return first;
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	defer(
		(async () => {
			await writer.write(encoder.encode(chrome));
			let end: string;
			try {
				end = await finishScript(await pending, path);
			} catch {
				end = `<script>location.reload()</script></body></html>`;
			}
			await writer.write(encoder.encode(end));
			await writer.close();
		})().catch(() => undefined)
	);
	return new Response(readable, {
		status: 200,
		headers: {
			'content-type': 'text/html; charset=UTF-8',
			'cache-control': 'private, no-store',
			'x-cfw-progressive': '1'
		}
	});
}
