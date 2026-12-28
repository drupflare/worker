import type { SiteEnv } from '../env';

/** the platform CPU limit one Durable Object invocation gets by default, in ms */
export const DEFAULT_CPU_LIMIT_MS = 30_000;

/** the invocation CPU limit the budgets are sized to, from `CPU_LIMIT_MS`; default 30000 */
export function cpuLimitMs(env: SiteEnv | undefined): number {
	const n = Number(env?.CPU_LIMIT_MS);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_CPU_LIMIT_MS;
}

/** a budget sized at the 30 s default, scaled to the configured invocation CPU limit */
export function cpuScaled(env: SiteEnv | undefined, value: number): number {
	return Math.round((value * cpuLimitMs(env)) / DEFAULT_CPU_LIMIT_MS);
}
