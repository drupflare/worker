import type { SiteEnv } from '../env';

/** the durabledb flags a default deploy runs; `DURABLEDB_FRAGMENT=0` is the kill switch */
export const DURABLEDB_DEFAULTS = { DURABLEDB_FRAGMENT: '1', DURABLEDB_STORE: 'capsules' } as const;

/**
 * The env durabledb reads at construction. Packed storage and the Continuum capsule store are on unless
 * `DURABLEDB_FRAGMENT=0`. A flag set explicitly keeps its value, and an object with packed storage off
 * or in `shadow` gets no capsule store.
 */
export function durabledbEnv(env: SiteEnv): SiteEnv {
	const record = env as unknown as Record<string, unknown>;
	const unset = (name: string) => record[name] === undefined || record[name] === '';
	const fragment = unset('DURABLEDB_FRAGMENT')
		? DURABLEDB_DEFAULTS.DURABLEDB_FRAGMENT
		: String(record['DURABLEDB_FRAGMENT']);
	const fillFragment = unset('DURABLEDB_FRAGMENT');
	const fillStore = fragment === '1' && unset('DURABLEDB_STORE');
	if (!fillFragment && !fillStore) return env;
	return {
		...env,
		...(fillFragment ? { DURABLEDB_FRAGMENT: fragment } : {}),
		...(fillStore ? { DURABLEDB_STORE: DURABLEDB_DEFAULTS.DURABLEDB_STORE } : {})
	} as unknown as SiteEnv;
}

/** the part of the packed runtime a space check reads */
type SpaceHost = { stats(): { store?: string | null } };

/**
 * Whether the object can hand a streaming chain a capsule space: packed storage is on, the flag asks for
 * capsules, and a store already open on this object is not a `pages` store, which keeps its format.
 */
export function capsuleSpaceOf(env: SiteEnv | undefined, host: SpaceHost | undefined): boolean {
	if (host === undefined) return false;
	if (
		String(
			(env as unknown as Record<string, unknown> | undefined)?.['DURABLEDB_STORE'] ?? ''
		) !== 'capsules'
	)
		return false;
	return host.stats().store !== 'pages';
}
