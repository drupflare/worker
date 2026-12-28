import type { Renderer } from '../../ops/prerender/types';
import type { SitePhpDurableObject } from '../../site-do';
import { wordpressRender } from '../../wordpress/site-php';
import { oneShotRenderer } from './one-shot';

/** the login cookie WordPress sets, named by the MD5 of the site address */
const LOGGED_IN = /^wordpress_logged_in_[0-9a-f]{32}=/;

/**
 * Whose session a cookie is and when its plans stop; undefined when it is not a live login.
 *
 * The login cookie is `user|expiration|token|hmac`, with the user's login name. The token counts only
 * while it is in that user's `session_tokens`, which WordPress keeps keyed by the SHA-256 of the token.
 * Plans stop halfway to the cookie's expiry, as the Drupal reader does.
 */
export async function wordpressSession(
	lane: SitePhpDurableObject,
	witness: string,
	now: number
): Promise<{ user: string; expires: number } | undefined> {
	const pair = witness
		.split(';')
		.map((p) => p.trim())
		.find((p) => LOGGED_IN.test(p));
	if (pair === undefined) return undefined;
	let value: string;
	try {
		value = decodeURIComponent(pair.slice(pair.indexOf('=') + 1));
	} catch {
		return undefined;
	}
	const parts = value.split('|');
	const [login = '', expiration = '', token = ''] = parts;
	if (parts.length !== 4 || login === '' || token === '') return undefined;
	const ends = Number(expiration) * 1000;
	if (!(ends > now)) return undefined;
	const sql = lane.ctx.storage.sql;
	const row = sql.exec('SELECT ID FROM wp_users WHERE user_login = ?', login).toArray()[0];
	const id = Number(row?.['ID'] ?? 0);
	if (!(id > 0)) return undefined;
	const meta = sql
		.exec(
			"SELECT meta_value FROM wp_usermeta WHERE user_id = ? AND meta_key = 'session_tokens'",
			id
		)
		.toArray()[0];
	const held = String(meta?.['meta_value'] ?? '');
	// session_tokens is a serialized array keyed by the token hash, so the key's text is enough
	if (!held.includes(`s:64:"${await sha256Hex(token)}";`)) return undefined;
	return { user: String(id), expires: now + (ends - now) / 2 };
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** a WordPress renderer: each render is one `wordpressRender` request with its effects held */
export function wordpressRenderer(lane: SitePhpDurableObject, origin: string): Renderer {
	return oneShotRenderer(lane, origin, (path, cookie, origin) =>
		wordpressRender(path, { origin, cookie })
	);
}
