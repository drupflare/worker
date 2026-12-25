import type { SiteEnv } from '../env';
import { parseJsonReply } from '../ops/json-reply';
import { isPaid } from '../ops/plan';
import type { SitePhpDurableObject } from '../site-do';
import {
	type ContinuedResult,
	type ContRecord,
	continuationPolls,
	flatCheckpointTables,
	pagedPolls,
	runContinued
} from './continuation';
import { type ElasticConfig, rerunPagedAfterRefusal } from './elastic';
import { GrowthRefused } from './growth/cap';
import { foldEffects } from './growth/retry';
import { loadedWeightsOf, plannerOn, routeClassOf } from './growth/weights';
import { keelTrace } from './keel-trace';
import { primePagedImage } from './paged-image-boot';
import { retireCheckpoints } from './retire';
import { noProgressSlices, stallVerdict } from './slice-budget';
import { acquireLease, releaseLease, runAsHolder } from './slice-lease';
import { elasticTrigger, stepBudgetMs } from './stepper';
import type { Payload } from './types';

const CACHE_CLEAR_PATH = '/admin/config/development/performance';

/**
 * form posts that outgrow the flat run in one request: the cache clear on the performance page and
 * the cron run on the cron page, which a refused flat POST cannot repeat (varbase: 503 out of memory)
 */
const HEAVY_POSTS: readonly string[] = [CACHE_CLEAR_PATH, '/admin/config/system/cron'];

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
	// paged costs 2 to 4 times the flat cpu, and a free cache clear died inside it
	if (pathname === CACHE_CLEAR_PATH && !isPaid(env)) return false;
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

/** a `KEEL_*` var that SiteEnv does not declare, or undefined */
function extraVar(env: SiteEnv | undefined, name: string): unknown {
	return env && name in env ? (env as unknown as Record<string, unknown>)[name] : undefined;
}

/**
 * whether a paged re-run runs its PHP in inline slices, `KEEL_INLINE_SLICES`; on by default through
 * keelEnv
 */
export function inlineSlicesOn(env: SiteEnv | undefined): boolean {
	return String(extraVar(env, 'KEEL_INLINE_SLICES') ?? '') === '1';
}

/** the most slices one inline run takes, `KEEL_INLINE_MAX_SLICES`; default 60 */
export const DEFAULT_INLINE_MAX_SLICES = 60;

/** the longest an inline run may start new slices, in ms, `KEEL_INLINE_MAX_MS`; default 120,000 */
export const DEFAULT_INLINE_MAX_MS = 120_000;

/** a whole number of at least 1 from a var, or the fallback */
function atLeastOne(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** an inline run that stopped before its program finished; the paged re-run answers its refusal */
export class InlineSlicesStopped extends Error {
	constructor(readonly reason: string) {
		super(`inline slices stopped: ${reason}`);
		this.name = 'InlineSlicesStopped';
	}
}

/** seams for {@link runSlicedInline}: the slice runner and the clock */
export interface InlineOptions {
	/** runs one slice; {@link runContinued} unless a test injects one */
	continued?: typeof runContinued;
	/** the clock, in ms */
	now?: () => number;
}

/**
 * Runs a PHP program on the paged interpreter as cut slices inside this one invocation and answers
 * the reply `site.runJson` would. Each slice is sized by {@link pagedPolls}, so no synchronous turn
 * passes the cap, and each cut awaits its own commit before the next slice starts. Nothing is
 * stored as a stepped job: a reset mid-run fails the request, as a refused run always has. The
 * checkpoint rows are retired however the run ends.
 *
 * The run holds the object's slice lease from its first slice to its end, as a stepped job's slice
 * does, so a job slice, a recycle or another request's drop cannot take the interpreter in the
 * awaits between two slices. Run 5 (arm 32) showed a render job booting between the slices of a
 * cache clear; the next slice of the clear then exited with status 137.
 */
export async function runSlicedInline(
	site: SitePhpDurableObject,
	program: string,
	config: ElasticConfig,
	options: InlineOptions = {}
): Promise<Payload> {
	// before the lease: the paged image's fetch and rows are never written inside a slice
	await primePagedImage(site);
	const lease = acquireLease(site);
	if (!lease) {
		keelTrace(site, 'inline-busy', { jobOpen: site.contOpen === true });
		throw new InlineSlicesStopped('busy');
	}
	try {
		return await runAsHolder(lease, () => inlineSlices(site, program, config, options));
	} finally {
		const dropped = releaseLease(site, lease);
		if (dropped !== undefined) keelTrace(site, 'php-drop-performed', { caller: dropped });
	}
}

async function inlineSlices(
	site: SitePhpDurableObject,
	program: string,
	config: ElasticConfig,
	options: InlineOptions
): Promise<Payload> {
	const continued = options.continued ?? runContinued;
	const now = options.now ?? Date.now;
	const maxSlices = atLeastOne(
		extraVar(site.env, 'KEEL_INLINE_MAX_SLICES'),
		DEFAULT_INLINE_MAX_SLICES
	);
	const maxMs = atLeastOne(extraVar(site.env, 'KEEL_INLINE_MAX_MS'), DEFAULT_INLINE_MAX_MS);
	const started = now();
	const base = continuationPolls(site.env, stepBudgetMs(site.env));
	const openBefore = site.contOpen;
	const sink: { out?: string } = {};
	let cont: ContRecord | undefined;
	let cuts = 0;
	try {
		for (let slice = 1; ; slice++) {
			if (slice > maxSlices) throw new InlineSlicesStopped('slices');
			if (now() - started >= maxMs) throw new InlineSlicesStopped('time');
			const polls = pagedPolls(base, false, config.frames, site.env);
			const ran: ContinuedResult | undefined = await continued(site, {
				fragment: cont ? '' : program,
				polls,
				pollsFor: (frames) => pagedPolls(base, false, frames, site.env),
				paged: config,
				cont,
				attempt: { k: slice, polls, lost: 0 },
				markAttempt: async () => undefined,
				onFinish: (out) => {
					sink.out = out;
				},
				onCut: () => undefined,
				onNoState: () => {
					throw new InlineSlicesStopped('no-state');
				}
			});
			if (ran === undefined)
				throw new InlineSlicesStopped(cuts === 0 ? 'unsliceable' : 'lost-after-cut');
			if (ran.state === 'finished') {
				if (sink.out === undefined) throw new InlineSlicesStopped('no-output');
				return await site.settleReply(parseJsonReply(sink.out));
			}
			cuts += 1;
			// the next slice boots a new interpreter, and a new tally
			foldEffects(site, site.effectBase);
			const progressed = ran.report.faults === undefined || ran.report.faults > 0;
			const stall = stallVerdict(
				{ idle: cont?.idle ?? 0 },
				progressed,
				noProgressSlices(site.env)
			);
			if (stall.action !== 'continue')
				throw new InlineSlicesStopped(`no progress at slice ${slice}`);
			cont = { ...ran.cont, idle: stall.idle };
		}
	} finally {
		if (cuts > 0) {
			site.storage.transactionSync(() => retireCheckpoints(site, flatCheckpointTables()));
			site.contOpen = openBefore;
			keelTrace(site, 'inline-end', { cuts });
		}
	}
}

/**
 * Runs a known heavy route on the paged interpreter from the start. When the paged lane declines
 * before it runs PHP (no arm, a cooldown, the trigger off) the route runs flat, as it did before; a
 * paged run that started and failed answers the refusal, and is not repeated on the flat path.
 * `program` is the PHP `render` runs; with `KEEL_INLINE_SLICES` on, the paged run is sliced
 * instead.
 */
export async function renderHeavyPaged<T>(
	site: SitePhpDurableObject,
	path: string,
	render: () => Promise<T>,
	flat: () => Promise<T> = render,
	program?: () => string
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
			true,
			program
		);
	} catch (e) {
		if (e !== refusal || (site.serveRetry?.retried ?? 0) > before) throw e;
		return flat();
	}
}

/** the path the database update runner reports its paged runs under */
const UPDB_PATH = '/updb';

/**
 * Runs one unit of a database update the way a stepped enable runs its steps: paged first on a paid
 * site with heavy routes on, otherwise flat. A flat run the governor refuses is re-run paged. That run is not
 * untouched, because the unit may already have written, so the effects ledger decides.
 */
export async function runUpdbUnit<T>(
	site: SitePhpDurableObject,
	render: () => Promise<T>,
	program?: () => string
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
				false,
				program
			);
		}
	};
	if (!heavyRoutesOn(site.env) || elasticTrigger(site.env) === 'off') return flat();
	// a free unit starts flat, because its paged run outlives the invocation
	if (!isPaid(site.env) && !learnedHeavy(site, UPDB_PATH)) return flat();
	return renderHeavyPaged(site, UPDB_PATH, render, flat, program);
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
