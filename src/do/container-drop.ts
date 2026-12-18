import type { SiteStore } from './host';
import { CONTAINER_DROP_KEY } from './keys';

/** how many quiet windows one burst may defer a rebuild for, before the rebuild starts anyway */
const BURST_WINDOWS = 10;

/** the first and the last container drop of the current burst, in ms */
interface DropBurst {
	first: number;
	last: number;
}

function readBurst(host: SiteStore): DropBurst | undefined {
	const raw = host.metaGet(CONTAINER_DROP_KEY);
	if (raw === null) return undefined;
	try {
		const burst = JSON.parse(raw) as Partial<DropBurst>;
		return typeof burst.first === 'number' && typeof burst.last === 'number'
			? { first: burst.first, last: burst.last }
			: undefined;
	} catch {
		return undefined;
	}
}

/** records a drop of the compiled container; a drop inside the burst extends it */
export function markContainerDrop(host: SiteStore): void {
	const now = host.nowMs();
	const first = readBurst(host)?.first ?? now;
	host.metaSet(CONTAINER_DROP_KEY, JSON.stringify({ first, last: now }));
}

/** whether a drop is recorded that no rebuild has started for, so the stored container is owed one */
export function containerDropPending(host: SiteStore): boolean {
	return host.metaGet(CONTAINER_DROP_KEY) !== null;
}

/** ends the burst, so the next drop starts a new one; a rebuild that starts has covered it */
export function clearContainerDrop(host: SiteStore): void {
	host.sql.exec('DELETE FROM cfw_meta WHERE k = ?', CONTAINER_DROP_KEY);
}

/**
 * When a rebuild that the alarm would start may start, in ms, or undefined when it may start now.
 *
 * The window runs from the last drop, so each drop in a burst pushes it out. A burst that outlasts
 * `BURST_WINDOWS` windows starts anyway, so a steady stream of commits cannot starve the rebuild.
 */
export function containerRebuildHold(host: SiteStore, quietMs: number): number | undefined {
	if (quietMs <= 0) return undefined;
	const burst = readBurst(host);
	if (burst === undefined) return undefined;
	const now = host.nowMs();
	if (now - burst.first >= quietMs * BURST_WINDOWS) return undefined;
	const until = burst.last + quietMs;
	return now < until ? until : undefined;
}
