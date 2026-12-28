import { passThroughHeaders } from '../helpers';

/** the user id a lane render answered as; never sent to a visitor */
export const RENDER_USER = 'x-cfw-render-user';

/** the headers a visitor's own answer would carry, rebuilt from a render payload's fields */
export function headersOf(payload: Record<string, unknown>): [string, string][] {
	const headers: [string, string][] = [];
	if (typeof payload['contentType'] === 'string')
		headers.push(['content-type', payload['contentType']]);
	// the visitor's answer serializes the raw list, so a filter here makes a seed disagree with it
	const tags = Array.isArray(payload['cacheTags'])
		? payload['cacheTags'].map((t: unknown) => String(t))
		: [];
	if (tags.length > 0) headers.push(['x-cfw-page-tags', JSON.stringify(tags)]);
	// whose page the render was, so an anonymous render is never kept as a signed-in visitor's
	if (typeof payload['uid'] === 'number') headers.push([RENDER_USER, String(payload['uid'])]);
	for (const [name, value] of Object.entries(passThroughHeaders(payload['passHeaders']))) {
		headers.push([name, value]);
	}
	if (Array.isArray(payload['setCookie'])) {
		for (const line of payload['setCookie']) {
			if (typeof line === 'string') headers.push(['set-cookie', line]);
		}
	}
	return headers;
}

/** the visitor's Cookie header a crawl carries, or the empty string */
export function cookieOf(headers: [string, string][]): string {
	return headers.find(([name]) => name.toLowerCase() === 'cookie')?.[1] ?? '';
}
