import type { SiteEnv } from '../env';

/**
 * N9: the parts Keel turns on, with the values run I needed. A part set explicitly keeps its value,
 * so an experiment can still override one part.
 */
export const KEEL_DEFAULTS: Readonly<Record<string, string>> = {
	REBUILD_STEPPED: '1',
	ELASTIC_TRIGGER: 'refusal',
	ELASTIC_FRAMES: '800',
	ELASTIC_STORE: 'packed:6',
	ELASTIC_SPILL_ROWS: '100000',
	KEEL_ONE_MEMORY: '1',
	KEEL_CUT: 'stream',
	KEEL_PAGED_BUDGET: '1',
	KEEL_RERUN_GUARD: '1',
	KEEL_RENDER_JOB: '1',
	KEEL_ADMISSION: '1',
	KEEL_CODEC: 'deflate',
	KEEL_COMMIT_MIB: '64',
	KEEL_PAGED_ARENA_MIB: '64',
	KEEL_HEAVY_ROUTES: '1',
	ARENA_PLANNER: '1'
};

/** N9: the parts `KEEL=0` (the kill switch) forces off, whatever else is set */
export const KEEL_OFF: Readonly<Record<string, string>> = {
	REBUILD_STEPPED: '0',
	ELASTIC_TRIGGER: 'off',
	KEEL_ONE_MEMORY: '0',
	KEEL_CUT: '',
	KEEL_PAGED_BUDGET: '0',
	KEEL_RERUN_GUARD: '0',
	KEEL_RENDER_JOB: '0',
	KEEL_ADMISSION: '0',
	KEEL_HEAVY_ROUTES: '0',
	ARENA_PLANNER: '0'
};

/**
 * N9: the env a request sees. Keel is on unless `KEEL=0`: every unset part is filled from
 * {@link KEEL_DEFAULTS} and a part set explicitly keeps its value. `KEEL=0` (or a stored kill switch)
 * forces {@link KEEL_OFF}, and `KEEL=explicit` fills nothing. It runs where the stored overrides are
 * applied, so a stored `KEEL=0` is a kill switch without a deploy. The default build ships the
 * unified interpreter, which runs unpaged and paged, so these defaults page without a paged config.
 */
export function keelEnv(env: SiteEnv): SiteEnv {
	const record = env as unknown as Record<string, unknown>;
	const master = String(record['KEEL'] ?? '');
	if (master === '0') return { ...env, ...KEEL_OFF } as SiteEnv;
	// only the parts set explicitly: a measurement or a spec that names every flag it wants
	if (master === 'explicit') return env;
	const missing = Object.keys(KEEL_DEFAULTS).filter(
		(name) => record[name] === undefined || record[name] === ''
	);
	if (missing.length === 0) return env;
	const filled: Record<string, unknown> = { ...record };
	for (const name of missing) filled[name] = KEEL_DEFAULTS[name];
	return filled as unknown as SiteEnv;
}
