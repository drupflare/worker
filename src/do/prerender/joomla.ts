import { JOOMLA_TABLE_PREFIX } from '../../joomla/claim';
import { JOOMLA_LIFETIME_MINUTES } from '../../joomla/config';
import { joomlaRender } from '../../joomla/site-php';
import { sessionCookieValue } from '../../ops/meters/auth-budget';
import type { Renderer } from '../../ops/prerender/types';
import type { SitePhpDurableObject } from '../../site-do';
import { oneShotRenderer } from './one-shot';

/**
 * Whose session a cookie is and when its plans stop, read from the lane's copy of `#__session`.
 *
 * The session id is the cookie's value. `time` is the last request, and the session ends one
 * lifetime after it; the plan stops halfway to that end, as the Drupal reader does.
 */
export async function joomlaSession(
	lane: SitePhpDurableObject,
	witness: string,
	now: number
): Promise<{ user: string; expires: number } | undefined> {
	const id = sessionCookieValue(witness, 'joomla');
	if (id === undefined || id === '') return undefined;
	let row: Record<string, unknown> | undefined;
	try {
		row = lane.ctx.storage.sql
			.exec(
				`SELECT userid, time, guest FROM ${JOOMLA_TABLE_PREFIX}session WHERE session_id = ?`,
				id
			)
			.toArray()[0];
	} catch {
		return undefined;
	}
	const user = Number(row?.['userid'] ?? 0);
	if (!(user > 0) || Number(row?.['guest'] ?? 1) !== 0) return undefined;
	const ends = (Number(row?.['time'] ?? 0) + JOOMLA_LIFETIME_MINUTES * 60) * 1000;
	return { user: String(user), expires: now + (ends - now) / 2 };
}

/** a Joomla renderer: each render is one `joomlaRender` request with its effects held */
export function joomlaRenderer(lane: SitePhpDurableObject, origin: string): Renderer {
	return oneShotRenderer(lane, origin, (path, cookie, origin) =>
		joomlaRender(path, { origin, cookie })
	);
}
