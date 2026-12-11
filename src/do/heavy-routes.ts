import type { SiteEnv } from '../env';
import type { SitePhpDurableObject } from '../site-do';
import { rerunPagedAfterRefusal } from './elastic';
import { GrowthRefused } from './growth/cap';
import { loadedWeightsOf, plannerOn, routeClassOf } from './growth/weights';
import { elasticTrigger } from './stepper';

/**
 * form posts that outgrow the flat run in one request: the cache clear on the performance page and
 * the cron run on the cron page, which a refused flat POST cannot repeat (varbase: 503 out of memory)
 */
const HEAVY_POSTS: readonly string[] = [
	'/admin/config/development/performance',
	'/admin/config/system/cron'
];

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
	return new GrowthRefused(
		undefined,
		new Error(`route ${path} is a known heavy route`),
		true,
		true
	);
}

/**
 * Runs a known heavy route on the paged interpreter from the start. When the paged lane declines
 * before it runs PHP (no arm, a cooldown, the trigger off) the route runs flat, as it did before; a
 * paged run that started and failed answers the refusal, and is not repeated on the flat path.
 */
export async function renderHeavyPaged<T>(
	site: SitePhpDurableObject,
	path: string,
	render: () => Promise<T>,
	flat: () => Promise<T> = render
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
		return flat();
	}
}

/** the path the database update runner reports its paged runs under */
const UPDB_PATH = '/updb';

/**
 * Runs one unit of a database update the way a stepped enable runs its steps: paged first when heavy
 * routes are on, otherwise flat. A flat run the governor refuses is re-run paged. That run is not
 * untouched, because the unit may already have written, so the effects ledger decides.
 */
export async function runUpdbUnit<T>(
	site: SitePhpDurableObject,
	render: () => Promise<T>
): Promise<T> {
	const flat = async (): Promise<T> => {
		try {
			return await render();
		} catch (e) {
			if (!(e instanceof GrowthRefused)) throw e;
			return rerunPagedAfterRefusal(
				site,
				e,
				elasticTrigger(site.env),
				render,
				UPDB_PATH,
				false
			);
		}
	};
	if (!heavyRoutesOn(site.env) || elasticTrigger(site.env) === 'off') return flat();
	return renderHeavyPaged(site, UPDB_PATH, render, flat);
}

/** whether the weight table has learned that this route refused, or was killed, on its flat run */
export function learnedHeavy(site: SitePhpDurableObject, path: string): boolean {
	if (!heavyRoutesOn(site.env) || elasticTrigger(site.env) === 'off') return false;
	return loadedWeightsOf(site).rows.get(routeClassOf(path))?.escalated === true;
}

/** files a route that refused on its flat run as escalated, so its next request runs paged first */
export function learnRefusal(site: SitePhpDurableObject, path: string, e: GrowthRefused): void {
	if (!plannerOn(site.env)) return;
	const peakMib = (e.refusal?.toBytes ?? 0) / 1_048_576;
	loadedWeightsOf(site).note(routeClassOf(path), peakMib, true);
}

/**
 * Runs a flat render, with an in-flight marker when its class is near the cap or already escalated.
 * A kill never reaches the end of the run, so the marker outlives it and the next boot escalates
 * the class. A refusal is not a kill, so the marker goes on a throw too.
 */
export async function markedFlatRun<T>(
	site: SitePhpDurableObject,
	path: string,
	run: () => Promise<T>
): Promise<T> {
	if (!plannerOn(site.env)) return run();
	const table = loadedWeightsOf(site);
	const route = routeClassOf(path);
	if (!table.shouldMark(route, site.growthCap)) return run();
	// two runs of one class in one object share the row; the first to finish clears it
	table.markRun(route);
	try {
		return await run();
	} finally {
		table.clearRun(route);
	}
}
