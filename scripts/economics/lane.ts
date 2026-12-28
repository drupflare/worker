/**
 * What the prerender lane and Continuum storage add to a paid account's bill, priced on the rate card in
 * `rates.ts`. Every input is a deployed reading from `scratchpad/prerender-results-2026-12-27.md`, or a
 * Continuum figure from `durabledb/TECHNICAL_REPORT.md`, read 2026-12-27. Nothing here is measured again.
 *
 * Run: `bun scripts/economics/lane.ts`
 */
import { DURABLE_OBJECTS, WORKERS_PAID } from './rates';

/** a MiB in decimal GB, the unit the duration meter bills */
const GB_PER_MIB = 1.048576 / 1000;

/** lane job: median CPU per job, the lane's peak interpreter memory, and rows written per job */
const LANE_JOB = {
	drupal: {
		cpuMs: 2600,
		peakMib: 182.0,
		rows: 2,
		source: 'results file, Drupal r2 and CPU median'
	},
	wordpress: {
		cpuMs: 7700,
		peakMib: 219.1,
		rows: 0,
		source: 'results file, WordPress r6 and CPU median'
	},
	joomla: {
		cpuMs: 2600,
		peakMib: 209.3,
		rows: 0,
		source: 'results file, Joomla r6 and CPU median'
	}
} as const;

/** rendered page CPU the kept plan replaces: warm bins (invalidation path) and a both-bins-cold render */
const RENDER_REPLACED_MS = { warmBins: 60.2, coldBins: 2127.0 } as const;
const KEPT_VIEW_CPU_MS = 1.0;

const perMillionCpu = WORKERS_PAID.usdPerMillionCpuMs;
const perMillionRows = DURABLE_OBJECTS.usdPerMillionRowsWritten;
const perMillionDoRequests = DURABLE_OBJECTS.usdPerMillionRequests;
const perMillionGbS = DURABLE_OBJECTS.usdPerMillionGbS;

/** dollars for one lane job; duration is bounded below by CPU, because the job's wall time is not read */
export function jobUsd(job: (typeof LANE_JOB)[keyof typeof LANE_JOB]): number {
	const cpu = (job.cpuMs / 1e6) * perMillionCpu;
	const rows = (job.rows / 1e6) * perMillionRows;
	const gbS = job.peakMib * GB_PER_MIB * (job.cpuMs / 1000);
	const duration = (gbS / 1e6) * perMillionGbS;
	const request = (1 / 1e6) * perMillionDoRequests;
	return cpu + rows + duration + request;
}

/** views a job must serve before it costs less than the renders it replaces; 1 ms is the kept plan's front CPU */
export function breakEvenViews(
	job: (typeof LANE_JOB)[keyof typeof LANE_JOB],
	renderMs: number
): number {
	const jobMs = job.cpuMs;
	return jobMs / (renderMs - KEPT_VIEW_CPU_MS);
}

/** Continuum on Keel's module-enable chain, deployed: 108 slices, rows over the chain and warm CPU per slice */
const CONTINUUM_CHAIN = {
	epochRows: 22708,
	spaceRows: 1957,
	epochWarmMsPerSlice: 1453,
	spaceWarmMsPerSlice: 2448,
	slices: 108
} as const;

export function chainUsd(): { rowsSaved: number; rowsUsdSaved: number; cpuUsdAdded: number } {
	const rowsSaved = CONTINUUM_CHAIN.epochRows - CONTINUUM_CHAIN.spaceRows;
	const rowsUsdSaved = (rowsSaved / 1e6) * perMillionRows;
	const extraMs =
		(CONTINUUM_CHAIN.spaceWarmMsPerSlice - CONTINUUM_CHAIN.epochWarmMsPerSlice) *
		CONTINUUM_CHAIN.slices;
	const cpuUsdAdded = (extraMs / 1e6) * perMillionCpu;
	return { rowsSaved, rowsUsdSaved, cpuUsdAdded };
}

function main(): void {
	const fmt = (n: number, d = 6) => n.toFixed(d);
	for (const [name, job] of Object.entries(LANE_JOB)) {
		const usd = jobUsd(job);
		console.log(
			`${name.padEnd(10)} job $${fmt(usd)} (${fmt(usd * 1000, 3)} per 1,000 jobs); ` +
				`breaks even at ${fmt(breakEvenViews(job, RENDER_REPLACED_MS.warmBins), 0)} kept views vs a warm render, ` +
				`${fmt(breakEvenViews(job, RENDER_REPLACED_MS.coldBins), 2)} vs a cold-bins render`
		);
	}
	const c = chainUsd();
	console.log(
		`continuum chain (108 slices, deployed): rows ${CONTINUUM_CHAIN.epochRows} -> ${CONTINUUM_CHAIN.spaceRows} ` +
			`(saves $${fmt(c.rowsUsdSaved, 4)}), extra CPU $${fmt(c.cpuUsdAdded, 4)} per chain`
	);
}

if (import.meta.main) main();
