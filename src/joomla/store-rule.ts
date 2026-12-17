import type { ServingRow, StoreInput } from '../ops/store-rule';

/** a hidden input named by a form token: Joomla checks it against the visitor's session */
const FORM_TOKEN = /<input\b[^>]*\bname\s*=\s*["']?[0-9a-f]{32}\b/i;

/** the directives that say a response is for one visitor or must not be kept */
const PRIVATE_DIRECTIVE = /(^|,)\s*(no-store|no-cache|private)\s*(,|$)/i;

const PRIVATE_PATH = /^\/(administrator|api)(\/|$)/;
const HTML_END = /<\/html>\s*$/i;

/** why a visitor's path may not be stored, or undefined; any query string is refused */
export function joomlaPathRefusal(path: string): string | undefined {
	if (path.includes('?')) return 'query';
	if (PRIVATE_PATH.test(path)) return 'private-path';
	return undefined;
}

/**
 * Why a Joomla response may not enter an anonymous store, or undefined when it may.
 *
 * Joomla answers every live response `no-store` unless something calls `allowCache(true)`, and a
 * guest response sets a session cookie, so the default site is refused here. The judge fails closed:
 * a caller that does not hold the body cannot scan it for a form token.
 */
export function joomlaRefusal(input: StoreInput): string | undefined {
	if (input.method.toUpperCase() !== 'GET') return 'method';
	if (input.path === undefined) return 'path-unknown';
	const pathReason = joomlaPathRefusal(input.path);
	if (pathReason !== undefined) return pathReason;
	if (input.status !== 200) return 'status';
	if (input.hasCookie) return 'cookie';
	if (input.hasAuthorization) return 'authorization';
	if (input.setsCookie) return 'set-cookie';
	if (PRIVATE_DIRECTIVE.test(input.cacheControl ?? '')) return 'cache-control';
	if (input.html === undefined) return 'body-unknown';
	if (FORM_TOKEN.test(input.html)) return 'form-token';
	if (input.html.trim() === '' || !HTML_END.test(input.html)) return 'incomplete';
	return undefined;
}

/**
 * Joomla's row of the serving table. The store stays off (`readable` is false) because nothing a
 * default site serves can pass the judge: the no-store and the guest cookie refuse it first.
 */
export const JOOMLA_SERVING: ServingRow = {
	compiledPlans: false,
	needsTags: true,
	readable: () => false,
	refuse: joomlaRefusal,
	pathRefusal: joomlaPathRefusal,
	staleGenerations: false
};
