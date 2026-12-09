import type { SiteEnv } from '../env';
import type { SitePhpDurableObject } from '../site-do';
import { rerunPagedAfterRefusal } from './elastic';
import { GrowthRefused } from './growth/cap';
import { elasticTrigger } from './stepper';

/** form posts that rebuild the whole site in one request; the cache clear on the performance page */
const HEAVY_POSTS: readonly string[] = ['/admin/config/development/performance'];

/** whether `KEEL_HEAVY_ROUTES=1` sends known heavy routes to the paged interpreter first */
export function heavyRoutesOn(env: SiteEnv | undefined): boolean {
	return String(env?.KEEL_HEAVY_ROUTES ?? '') === '1';
}

/** `KEEL_HEAVY_PATHS`: extra exact paths, comma separated, heavy for any method */
function extraPaths(env: SiteEnv | undefined): string[] {
	return String(env?.KEEL_HEAVY_PATHS ?? '')
		.split(',')
		.map((p) => p.trim())
		.filter((p) => p !== '');
}

/** whether a request to this path is one the flat run is known to trip on */
export function isHeavyRoute(env: SiteEnv | undefined, method: string, path: string): boolean {
	if (!heavyRoutesOn(env)) return false;
	const pathname = path.split('?')[0] ?? path;
	if (extraPaths(env).includes(pathname)) return true;
	return method.toUpperCase() === 'POST' && HEAVY_POSTS.includes(pathname);
}

/** the stand-in for a refusal that never happened: nothing has run, so nothing needs undoing */
export function heavyRefusal(path: string): GrowthRefused {
	return new GrowthRefused(undefined, new Error(`route ${path} is a known heavy route`), true);
}

/**
 * Runs a known heavy route on the paged interpreter from the start. When the paged lane declines
 * before it runs PHP (no arm, a cooldown, the trigger off) the route runs flat, as it did before; a
 * paged run that started and failed answers the refusal, and is not repeated on the flat path.
 */
export async function renderHeavyPaged<T>(
	site: SitePhpDurableObject,
	path: string,
	render: () => Promise<T>
): Promise<T> {
	const refusal = heavyRefusal(path);
	const before = site.serveRetry?.retried ?? 0;
	try {
		return await rerunPagedAfterRefusal(
			site,
			refusal,
			elasticTrigger(site.env),
			render,
			path,
			true
		);
	} catch (e) {
		if (e !== refusal || (site.serveRetry?.retried ?? 0) > before) throw e;
		return render();
	}
}
