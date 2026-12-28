import type { SiteEnv } from '../../env';

/**
 * The routes the registry covers when no list is given: the cache flush and the cron run. Each does
 * its work on top of everything a serving interpreter has compiled: a Thunder flush grew linear
 * memory past the cap, and a Panopoly cron POST was reset for memory on a 25 minute old isolate.
 */
export const FRESH_FIRST_DEFAULT: readonly string[] = [
	'POST /admin/config/development/performance',
	'POST /admin/config/system/cron'
];

/** how a request on the list is treated: not at all, or the object resets itself before it runs */
export type FreshFirstMode = 'off' | 'abort';

/**
 * Reads `FRESH_FIRST_ROUTES`. Unset is off, since an abort does not free the interpreter: module
 * scope keeps it, and the retry booted beside it (r12, 96 MiB resident). The word `abort` turns on
 * the built-in route, and a comma list of `METHOD /path` entries (a bare path means POST) replaces
 * it. `0` or an empty value is off.
 *
 * Abort mode writes the record, aborts the object, and the front worker repeats the request once.
 * It costs one cold boot and one repeat for each matching request.
 */
export function freshFirstConfig(env?: SiteEnv): {
	mode: FreshFirstMode;
	routes: readonly string[];
} {
	const raw = env?.FRESH_FIRST_ROUTES;
	if (raw === undefined) return { mode: 'off', routes: [] };
	const entries = String(raw)
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry !== '');
	if (entries.length === 0 || entries.every((entry) => entry === '0')) {
		return { mode: 'off', routes: [] };
	}
	const routes = entries.filter((entry) => entry !== 'abort');
	return { mode: 'abort', routes: routes.length > 0 ? routes : FRESH_FIRST_DEFAULT };
}

/** the routes the registry holds; empty when it is off */
export function freshFirstRoutes(env?: SiteEnv): readonly string[] {
	return freshFirstConfig(env).routes;
}

/**
 * The forms one request path can take for the match: the query dropped, percent-escapes decoded,
 * repeated and trailing slashes removed, and the same again without a leading language prefix
 * (`/en`, `/pt-br`), since a multilingual site serves one route under each.
 */
export function pathForms(path: string): string[] {
	let pathname = path.split(/[?#]/, 1)[0] ?? '';
	try {
		pathname = decodeURIComponent(pathname);
	} catch {
		// a malformed escape matches as sent
	}
	const clean = pathname.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
	const unprefixed = clean.replace(/^\/[a-z]{2,3}(-[a-z]{2,4})?(?=\/)/i, '');
	return unprefixed === clean ? [clean] : [clean, unprefixed];
}

/** whether a request for `path` with `method` is on the registry's list */
export function freshFirstMatch(env: SiteEnv | undefined, method: string, path: string): boolean {
	const routes = freshFirstRoutes(env);
	if (routes.length === 0) return false;
	const want = method.toUpperCase();
	const forms = pathForms(path);
	return routes.some((entry) => {
		const [first, ...rest] = entry.split(/\s+/);
		const [m, p] = rest.length > 0 ? [first!.toUpperCase(), rest[0]!] : ['POST', first!];
		return m === want && forms.includes(p);
	});
}

/** the header the front worker sets on its one repeat after the object aborted itself */
export const FRESH_FIRST_RETRY_HEADER = 'x-cfw-retried';

/** the value of {@link FRESH_FIRST_RETRY_HEADER} that tells the object not to abort again */
export const FRESH_FIRST_RETRY_VALUE = 'abort';

/** set by the front worker when the platform killed the object before this one */
export const KILL_HEADER = 'x-cfw-killed';

/** the object path the front worker calls when it has no repeat to carry that news on */
export const KILL_PATH = '/__killed';

/** the reason the object aborts with, which the front worker reads off the failed fetch */
export const FRESH_FIRST_ABORT_REASON = 'cfw-fresh-first-abort';

/** whether a failed `stub.fetch()` is the object's own abort */
export function isFreshFirstAbort(e: unknown): boolean {
	return String((e as { message?: unknown } | null)?.message ?? '').includes(
		FRESH_FIRST_ABORT_REASON
	);
}

/**
 * Whether this request makes the object abort itself.
 *
 * Only in `abort` mode, only for a registered route, only with an interpreter resident, and never
 * for the front worker's repeat, which carries {@link FRESH_FIRST_RETRY_HEADER}: that is what
 * keeps the pair from looping. Nothing has run when this answers true, so a repeat is safe.
 */
export function freshFirstAbortDue(
	env: SiteEnv | undefined,
	method: string,
	path: string,
	retryHeader: string | null,
	resident: boolean
): boolean {
	if (!resident || retryHeader === FRESH_FIRST_RETRY_VALUE) return false;
	return freshFirstMatch(env, method, path);
}
