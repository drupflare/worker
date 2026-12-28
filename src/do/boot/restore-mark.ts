import type { SitePhpDurableObject } from '../../site-do';
import { keelTrace } from '../keel-trace';

/** the meta key a restored boot holds until the first PHP run on its image ends */
export const RESTORE_MARK_KEY = 'restore_inflight';

/** writes and syncs the mark before PHP runs on a restored image */
export async function markRestore(site: SitePhpDurableObject): Promise<void> {
	site.metaSet(RESTORE_MARK_KEY, String(site.nowMs()));
	await site.storage.sync();
}

/** clears the mark when the first run on the image returns or throws */
export function clearRestoreMark(site: { metaSet(key: string, value: unknown): void }): void {
	site.metaSet(RESTORE_MARK_KEY, '');
}

/** whether a restored boot was killed before its first run ended; a left-over mark is that kill */

export function restoreKilled(site: SitePhpDurableObject): boolean {
	if (!site.metaGet(RESTORE_MARK_KEY)) return false;
	clearRestoreMark(site);
	site.serveRetry ??= { retried: 0, failed: 0, refused: {} };
	site.serveRetry.killed = (site.serveRetry.killed ?? 0) + 1;
	keelTrace(site, 'restore-killed', { killed: site.serveRetry.killed });
	return true;
}
