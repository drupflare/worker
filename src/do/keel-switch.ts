import type { SiteEnv } from '../env';
import { cpuScaled } from './cpu-limit';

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
	ARENA_PLANNER: '1',
	KEEL_CHAIN_SLICES: '1',
	KEEL_INLINE_SLICES: '1'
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
	ARENA_PLANNER: '0',
	KEEL_CHAIN_SLICES: '0',
	KEEL_INLINE_SLICES: '0'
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

/** the most cut slices one invocation runs back to back; `KEEL_CHAIN_MAX`, default 8 */
export const DEFAULT_CHAIN_MAX = 8;

/** the poll cap of a chained slice, before the paged frame factor; `KEEL_CHAIN_POLLS`, default 800,000 */
export const DEFAULT_CHAIN_POLLS = 800_000;

/** most polls since the last confirmed commit; `KEEL_CHAIN_SPAN_POLLS`, default 1,600,000 */
export const DEFAULT_CHAIN_SPAN_POLLS = 1_600_000;

/** the most wall ms a chain may have run, read after a real yield; `KEEL_CHAIN_WALL_MS`, default 12,000 */
export const DEFAULT_CHAIN_WALL_MS = 12_000;

/**
 * refused polls in a slice that make the chain confirm before the next one; `KEEL_CHAIN_REFUSALS`,
 * default 20,000. A slice that sat under a frame the cut cannot leave runs on for millions of polls,
 * and the next slice often does too, so it must not start on writes nobody has confirmed.
 */
export const DEFAULT_CHAIN_REFUSALS = 20_000;

/** a flag read off the env by name; the chain flags are not in the `SiteEnv` type */
function flagOf(env: SiteEnv | undefined, name: string): unknown {
	return (env as unknown as Record<string, unknown> | undefined)?.[name];
}

/** whether a cut runs the next slice in the same invocation; `KEEL_CHAIN_SLICES`, on via {@link keelEnv} */
export function chainSlicesOn(env: SiteEnv | undefined): boolean {
	return String(flagOf(env, 'KEEL_CHAIN_SLICES') ?? '') === '1';
}

/** whether a chain's last commit runs on into the next invocation; `KEEL_CHAIN_NOWAIT=1`, off by default */
export function chainNowaitOn(env: SiteEnv | undefined): boolean {
	return String(flagOf(env, 'KEEL_CHAIN_NOWAIT') ?? '') === '1';
}

/** a whole number of at least 1 from a flag, or the fallback */
function atLeastOne(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/** {@link DEFAULT_CHAIN_MAX} unless `KEEL_CHAIN_MAX` names a count */
export function chainMax(env: SiteEnv | undefined): number {
	return atLeastOne(flagOf(env, 'KEEL_CHAIN_MAX'), DEFAULT_CHAIN_MAX);
}

/** {@link DEFAULT_CHAIN_POLLS} scaled to `CPU_LIMIT_MS`, unless `KEEL_CHAIN_POLLS` names a budget */
export function chainPolls(env: SiteEnv | undefined): number {
	return atLeastOne(flagOf(env, 'KEEL_CHAIN_POLLS'), cpuScaled(env, DEFAULT_CHAIN_POLLS));
}

/** {@link DEFAULT_CHAIN_SPAN_POLLS} scaled to `CPU_LIMIT_MS`, unless `KEEL_CHAIN_SPAN_POLLS` names a budget */
export function chainSpanPolls(env: SiteEnv | undefined): number {
	return atLeastOne(
		flagOf(env, 'KEEL_CHAIN_SPAN_POLLS'),
		cpuScaled(env, DEFAULT_CHAIN_SPAN_POLLS)
	);
}

/** {@link DEFAULT_CHAIN_REFUSALS} unless `KEEL_CHAIN_REFUSALS` names a count */
export function chainRefusals(env: SiteEnv | undefined): number {
	return atLeastOne(flagOf(env, 'KEEL_CHAIN_REFUSALS'), DEFAULT_CHAIN_REFUSALS);
}

/** {@link DEFAULT_CHAIN_WALL_MS} unless `KEEL_CHAIN_WALL_MS` names a limit */
export function chainWallMs(env: SiteEnv | undefined): number {
	return atLeastOne(flagOf(env, 'KEEL_CHAIN_WALL_MS'), DEFAULT_CHAIN_WALL_MS);
}
