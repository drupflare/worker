import { writeTargetTable } from '../db/write/tally';
import { JOOMLA_TABLE_PREFIX } from './claim';

/** tables a view, a sign-in or a save writes beside the content; no page shows their rows */
const QUIET_TABLES = new Set([
	'session',
	'action_logs',
	'history',
	'banners',
	'redirect_links',
	'messages',
	'mail',
	'privacy_requests',
	'privacy_consents',
	'user_keys'
]);

/** columns a view or a sign-in moves: a hit counter, a last visit, a banner's impressions and clicks */
const QUIET_COLUMNS = new Set(['hits', 'lastvisitdate', 'impmade', 'clicks']);

/**
 * Whether a MySQL statement changes what a page shows, so the generation must move.
 *
 * A write to a table no page reads, or an UPDATE that moves only a view counter, is not one. Any
 * other write to a site table is, including a content save, which also writes `#__content` itself.
 */
export function joomlaPageWrite(sql: string): boolean {
	const table = writeTargetTable(sql);
	if (table === undefined || !table.startsWith(JOOMLA_TABLE_PREFIX)) return false;
	if (QUIET_TABLES.has(table.slice(JOOMLA_TABLE_PREFIX.length).toLowerCase())) return false;
	if (/^\s*UPDATE\b/i.test(sql)) {
		const set = /\bSET\b([\s\S]*?)(\bWHERE\b|$)/i.exec(sql)?.[1] ?? '';
		const columns = [...set.matchAll(/(?:^|,)\s*[`"]?(\w+)[`"]?\s*=/g)].map((m) =>
			m[1]!.toLowerCase()
		);
		if (columns.length > 0 && columns.every((c) => QUIET_COLUMNS.has(c))) return false;
	}
	return true;
}
