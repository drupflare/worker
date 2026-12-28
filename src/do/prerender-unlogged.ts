/**
 * Marks a change the replication log does not carry, so the prerender lane is copied in full rather
 * than brought forward from the log.
 *
 * @module
 */
import { writeTargetTable } from '../db/write/tally';
import { identityWrite } from '../ops/edge/identity-writes';
import { classifyState } from '../ops/replica/state-inventory';
import type { SitePhpDurableObject } from '../site-do';

/** names what bypassed the log since the last full copy, or is empty */
export const UNLOGGED_KEY = 'prerender_unlogged';

// one mark an incarnation is enough, and a meta write is a billed row
const marked = new WeakSet<SitePhpDurableObject>();

/** records that the log no longer describes everything that changed */
export function noteUnlogged(site: SitePhpDurableObject, what: string): void {
	const env = site.env as { PRERENDER?: string; PRERENDER_LANES?: unknown } | undefined;
	if (String(env?.PRERENDER ?? '') !== '1' || env?.PRERENDER_LANES === undefined) return;
	if (marked.has(site)) return;
	marked.add(site);
	site.metaSet(UNLOGGED_KEY, what);
}

/**
 * {@link noteUnlogged} for a statement the primary ran; `key_value` writes are all logged.
 *
 * A change to who a user is must reach the lane, so one on any table outside the log marks it too.
 */
export function noteUnloggedWrite(site: SitePhpDurableObject, sql: string, params?: unknown): void {
	const table = writeTargetTable(sql);
	if (table === undefined || table.startsWith('key_value')) return;
	const status = classifyState(table);
	if (status === 'AUTHORITATIVE') return;
	if (status === 'REPLICABLE_DERIVED' || status === 'UNKNOWN' || identityWrite(sql, params)) {
		noteUnlogged(site, table);
	}
}

/** forgets the mark as a full copy starts, so a change during the copy marks it again */
export function clearUnlogged(site: SitePhpDurableObject): void {
	marked.delete(site);
	site.metaSet(UNLOGGED_KEY, '');
}
