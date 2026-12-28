import type { SiteEnv } from '../env';
import { parseJsonReply } from '../ops/json-reply';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { isModuleName } from '../util/php';
import { firstRow } from '../util/sql';
import { admissionOn, admissionWaitMs, admit, reclaimAdmission } from './admission';
import type { CompileLane } from './compile-lane';
import {
	continuationEnabled,
	ContinuationFailed,
	continuationPolls,
	CutRefused,
	endLiveChain,
	flatCheckpointTables,
	halvedPagedPolls,
	halvedPolls,
	MAX_LOST_SLICES,
	pagedPolls,
	pruneCheckpoints,
	runContinued,
	SliceCommitRejected,
	type AttemptNotes,
	type ContAttempt,
	type ContinuedResult,
	type ContReason,
	type ContRecord,
	type SlicePhase,
	type SlicePhases,
	type SliceReport
} from './continuation';
import { SliceStalled } from './deadline';
import { elasticConfig, type ElasticConfig } from './elastic';
import { GrowthRefused, syncGrowthCap } from './growth/cap';
import { keelStats } from './keel-stats';
import {
	chainMax,
	chainNowaitOn,
	chainPolls,
	chainRefusals,
	chainSlicesOn,
	chainSpanPolls,
	chainWallMs
} from './keel-switch';
import { keelTrace, keelTraceOn } from './keel-trace';
import { STEP_JOB_KEY } from './keys';
import { primePagedImage } from './paged-image-boot';
import { retireCheckpoints } from './retire';
import { startFlatCooldown } from './route-ledger';
import {
	commitBudgetBytes,
	escalatedFrames,
	nextSliceBoost,
	noProgressSlices,
	retryAttempt,
	SliceOverrun,
	stallVerdict
} from './slice-budget';
import { acquireLease, releaseLease, runAsHolder, SliceInterpreterLost } from './slice-lease';
import type { Payload, Row } from './types';

/**
 * What `STEPPED_OPS` asks for: `0` never steps, `always` steps every operation, anything else
 * (the default) lets the planner step only an operation predicted to outrun the budget.
 */
export function stepMode(env: SiteEnv | undefined): 'off' | 'planner' | 'always' {
	const v = String(env?.STEPPED_OPS ?? '').trim();
	return v === '0' ? 'off' : v === 'always' ? 'always' : 'planner';
}

/**
 * The CPU one enabled module is predicted to cost, in ms. 12,000 is the middle of the deployed
 * cpuTime of one-module invocations, boot included, on a module site (11.9, 12.5, 14.1 and 15.9 s);
 * a smaller site read 5.2 to 6.2 s. Boot is shared by the modules of one call, so it overstates a
 * module, which errs toward stepping. `STEP_MODULE_COST_MS` overrides it.
 */
export const DEFAULT_MODULE_COST_MS = 12_000;

/** whether `count` modules are predicted to cost more PHP time than one invocation may spend */
export function plannedOverBudget(count: number, env: SiteEnv | undefined): boolean {
	const n = Number(env?.STEP_MODULE_COST_MS);
	const per = Number.isFinite(n) && n > 0 ? n : DEFAULT_MODULE_COST_MS;
	return count * per > stepBudgetMs(env);
}

/** the PHP time one invocation may spend on steps before it answers 202; default 20 s */
export function stepBudgetMs(env: SiteEnv | undefined): number {
	const n = Number(env?.STEP_BUDGET_MS);
	return Number.isFinite(n) && n > 0 ? n : 20_000;
}

/**
 * The least a step is charged against the budget, in ms. The platform clock does not advance
 * across a step, so cpuTime cannot be read in the object and host calls times kappa is the only
 * estimate, and it does not separate sites: two modules with the same call count ran 3.5 s and
 * 11 s of cpuTime, and a module install of 72,575 calls (an estimate of 9.4 s) ran 35.9 s. Two
 * steps in one call took 23.9 s of cpuTime and 30.3 s of wall time against a kill line between
 * 30.3 and 32.4 s. The default equals the budget, so an invocation runs one step; a client that
 * knows its steps are cheap lowers it. `STEP_FLOOR_MS` overrides it.
 */
export const DEFAULT_STEP_FLOOR_MS = 20_000;

/** the least one step is charged; a missing or non-positive value is the default */
export function stepFloorMs(env: SiteEnv | undefined): number {
	const n = Number(env?.STEP_FLOOR_MS);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_STEP_FLOOR_MS;
}

/** the steps of one operation and how far it got; `next` only moves with a step's own commit */
export interface StepJob {
	/** what the operation is for, the key a poll finds it by */
	name: string;
	/** one entry per step, in order */
	plan: string[];
	/** the index of the step that has not committed yet */
	next: number;
	/** when the job began */
	startedAt: number;
	/** what the committed steps reported as added, so the last body can list them all */
	added?: string[];
	/** the checkpoint of the step in flight, present while a cut step has slices left */
	cont?: ContRecord;
	/** a slice written before PHP ran; one still here at the next entry means that slice died */
	attempt?: ContAttempt;
	/** why the job cannot continue; every poll answers it until the job is abandoned */
	failure?: { reason: ContReason; detail: string };
	/** the step that holds a handle with no name, which runs without a cut */
	plain?: number;
	/** the step a governor refusal sent to the paged interpreter; cleared when it commits */
	paged?: number;
	/** the object's row meter when the job began; the row cap counts from it, absent when no cap was passed */
	rowsAt?: number;
	/** slices lost over the whole job; a commit does not reset it, and a claim ends failed at its ceiling */
	lostTotal?: number;
	/** the container lane a container job compiles on, present while the lane runs it */
	compile?: CompileLane;
	/** a container lane compile fell back, so the primary compiles this job itself */
	laneTried?: true;
}

/** the slices a claim may lose across its whole job before it ends failed, whatever commits between them */
const CLAIM_MAX_LOST_TOTAL = 10;

/** what `ELASTIC_TRIGGER` asks for: `refusal` pages a step the governor refused, `always` every step */
export function elasticTrigger(env: SiteEnv | undefined): 'off' | 'refusal' | 'always' {
	const v = String(env?.ELASTIC_TRIGGER ?? '').trim();
	return v === 'refusal' || v === 'always' ? v : 'off';
}

/** how an advance ended; `busy` means another invocation holds the lease and nothing ran */
export type StepOutcome =
	| { state: 'busy' }
	| { state: 'done'; job: StepJob; steps: number; reply?: Payload }
	| {
			state: 'more';
			job: StepJob;
			steps: number;
			why: 'budget' | 'memory' | 'continuation' | 'lost';
			slice?: SliceReport;
			reply?: Payload;
	  }
	| { state: 'failed'; job: StepJob; steps: number; reply: Payload }
	| { state: 'refused'; job: StepJob; steps: number; step: string; error: GrowthRefused };

/** thrown when a job's name or a planned step is not a Drupal machine name */
export class InvalidStepName extends Error {
	constructor() {
		super('a step name is not a Drupal machine name');
	}
}

/** thrown from a step's checkpoint hook; the slice rolls back */
class StepFailed extends Error {
	constructor(readonly reply: Payload) {
		super('the step reported a failure');
	}
}

/** the modules a module needs that are not installed, dependencies first, ending with the module */
export const ENABLE_PLAN_PHP = `<?php
$want = $GLOBALS['__cfw_enable_module'] ?? '';
$list = \\Drupal::service('extension.list.module')->reset()->getList();
$installed = \\Drupal::configFactory()->get('core.extension')->get('module') ?: [];
$seen = [];
$out = [];
$visit = function ($m) use (&$visit, &$seen, &$out, $list, $installed) {
	if (isset($installed[$m]) || isset($seen[$m]) || !isset($list[$m])) {
		return;
	}
	$seen[$m] = true;
	foreach (array_keys($list[$m]->requires) as $d) {
		$visit($d);
	}
	$out[] = $m;
};
$visit($want);
echo json_encode(['ok' => isset($list[$want]), 'plan' => $out]);
`;

/** reads the stored job for `name`, or undefined */
export function readStepJob(site: SitePhpDurableObject, name: string): StepJob | undefined {
	try {
		const raw = site.metaGet(STEP_JOB_KEY);
		const job = raw ? (JSON.parse(raw) as StepJob) : undefined;
		return job && job.name === name && Array.isArray(job.plan) && job.plan.every(isModuleName)
			? job
			: undefined;
	} catch {
		return undefined;
	}
}

/** forgets the stored job */
export function clearStepJob(site: SitePhpDurableObject): void {
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', STEP_JOB_KEY);
	site.contOpen = false;
}

/**
 * Whether a cut step is waiting for its next slice. Read from the job row once per object and
 * kept; the serve path asks on every request.
 */
export function continuationOpen(site: SitePhpDurableObject): boolean {
	if (site.contOpen !== undefined) return site.contOpen;
	let open = false;
	try {
		const raw = site.metaGet(STEP_JOB_KEY);
		open = raw !== null && (JSON.parse(raw) as StepJob).cont !== undefined;
	} catch {
		open = false;
	}
	site.contOpen = open;
	return open;
}

/** the name of the stored job whose checkpoint is cut, or undefined when no job is cut */
export function cutJobName(site: SitePhpDurableObject): string | undefined {
	try {
		const raw = site.metaGet(STEP_JOB_KEY);
		const job = raw ? (JSON.parse(raw) as StepJob) : undefined;
		return job?.cont !== undefined ? job.name : undefined;
	} catch {
		return undefined;
	}
}

/** ends a job the owner has given up on: the job and any checkpoint go, the committed rows stay */
export function abandonStepJob(site: SitePhpDurableObject, reason: string): void {
	keelTrace(site, 'job-abandoned', { reason });
	site.storage.transactionSync(() => {
		// N5: the chain's tables are renamed in one statement and reaped later, never deleted here
		retireCheckpoints(site, flatCheckpointTables());
		clearStepJob(site);
		releaseOrphanLocks(site);
	});
}

/**
 * {@link abandonStepJob} with the checkpoint rows deleted a batch per commit, under the lease so no
 * poll advances the job meanwhile. A lease that is busy falls back to the one-transaction abandon.
 */
export async function abandonStepJobStaged(
	site: SitePhpDurableObject,
	reason: string
): Promise<void> {
	const lease = acquireLease(site);
	if (!lease) return abandonStepJob(site, reason);
	try {
		keelTrace(site, 'job-abandoned', { reason, staged: true });
		site.storage.transactionSync(() => {
			retireCheckpoints(site, flatCheckpointTables());
			clearStepJob(site);
			releaseOrphanLocks(site);
		});
	} finally {
		releaseLease(site, lease);
	}
}

/**
 * Deletes the lock rows an abandoned job left and returns how many; persistent locks carry a
 * far-future expiry and stay.
 */
export function releaseOrphanLocks(site: SitePhpDurableObject): number {
	const present = site.sql
		.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'semaphore'")
		.toArray();
	if (present.length === 0) return 0;
	// at abandon no PHP of the job runs, so no lock row belongs to a live run
	const cutoff = site.nowMs() / 1000 + 86_400;
	const count = site.sql.exec<Row<{ n: number }>>(
		'SELECT COUNT(*) AS n FROM semaphore WHERE expire < ?',
		cutoff
	);
	const released = Number(firstRow(count)?.n ?? 0);
	site.sql.exec('DELETE FROM semaphore WHERE expire < ?', cutoff);
	keelTrace(site, 'locks-released', { count: released });
	return released;
}

/** starts a sync the slice does not wait for; a failure is noted, never thrown into the slice */
function syncInBackground(site: SitePhpDurableObject, what: string): Promise<void> {
	const p = site.storage.sync().then(
		() => keelTrace(site, `${what}-synced`, {}),
		(e) => {
			site.noteError(`${what}-sync`, e);
			keelTrace(site, `${what}-sync-failed`, { error: errorMessage(e) });
		}
	);
	try {
		site.ctx.waitUntil(p);
	} catch {
		// the sync still runs; only the isolate's hold on it is missing
	}
	return p;
}

/** writes the attempt marker; the run marker waits for its commit before PHP starts */
export async function writeAttemptMarker(
	site: SitePhpDurableObject,
	before: StepJob,
	attempt: ContAttempt,
	phase: SlicePhase,
	notes?: AttemptNotes
): Promise<void> {
	site.metaSet(
		STEP_JOB_KEY,
		JSON.stringify({ ...before, attempt: { ...attempt, phase, ...notes } })
	);
	const synced = syncInBackground(site, 'attempt');
	// an open write lock times out at 30 s, and the PHP after this runs in one turn
	if (phase === 'run' && notes === undefined) await synced;
}

// a RuntimeError is a trap in the interpreter; the slice that hit it is retried, not abandoned
function isLostSlice(e: unknown): boolean {
	return (
		e instanceof SliceInterpreterLost ||
		e instanceof SliceCommitRejected ||
		// a stalled boot and an overrun are retried on the halved polls and the doubled ceiling
		e instanceof SliceStalled ||
		e instanceof SliceOverrun ||
		e instanceof WebAssembly.RuntimeError ||
		(e as Error)?.name === 'RuntimeError'
	);
}

/** why a chain ends before its next slice; `finished` is a step that ran to its end */
type ChainEnd =
	'finished' | 'max' | 'span' | 'bytes' | 'stall' | 'oversized' | 'budget' | 'wall' | 'refusals';

/** a real yield, so `Date.now()` has caught up with the CPU a synchronous PHP turn used */
const refreshClock = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** the rules a cut must pass to run the next slice in the same invocation; undefined when it may */
function chainStop(
	site: SitePhpDurableObject,
	state: {
		chainRun: number;
		spent: number;
		budget: number;
		unconfirmedBytes: number;
		idle: number;
		rowCapHit: boolean;
		wallMs: number;
	}
): ChainEnd | undefined {
	if (state.idle > 0) return 'stall';
	if (state.wallMs >= chainWallMs(site.env)) return 'wall';
	if (state.spent >= state.budget || state.rowCapHit) return 'budget';
	if (site.oversized()) return 'oversized';
	if (state.chainRun >= chainMax(site.env)) return 'max';
	if (state.unconfirmedBytes >= commitBudgetBytes(site.env)) return 'bytes';
	return undefined;
}

/** awaits a slice's deferred commit and traces why the chain confirmed; no deferred commit, no-op */
async function confirmSlice(
	site: SitePhpDurableObject,
	ran: { report: { phases: SlicePhases }; pending?: () => Promise<number> },
	reason: ChainEnd
): Promise<void> {
	if (ran.pending === undefined) return;
	keelStats.chainConfirms = (keelStats.chainConfirms ?? 0) + 1;
	keelTrace(site, 'chain-confirm', { reason });
	ran.report.phases.commitMs = await ran.pending();
}

/** a commit a mid-chain confirm started and did not wait for; `before` is the job its slice started from */
interface InFlight {
	before: StepJob;
	ran: { report: { phases: SlicePhases } };
	polls: number;
	settled: Promise<{ ok: true; ms: number } | { ok: false; error: unknown }>;
}

/** the commits a chain started and has not checked; they land in the order they were started */
interface Pipe {
	flights: InFlight[];
}

/** a chain's last commit, left running when the invocation ends; the next chain end settles it */
const carriedCommits = new WeakMap<SitePhpDurableObject, Pipe>();

/** starts a slice's deferred commit without awaiting it; the next confirm or the chain's end settles it */
function startCommit(
	site: SitePhpDurableObject,
	ran: { report: { phases: SlicePhases }; pending?: () => Promise<number> },
	before: StepJob,
	polls: number,
	reason: ChainEnd
): InFlight | undefined {
	if (ran.pending === undefined) return undefined;
	keelStats.chainConfirms = (keelStats.chainConfirms ?? 0) + 1;
	keelTrace(site, 'chain-confirm', { reason, pipelined: true });
	const settled = ran.pending().then(
		(ms) => ({ ok: true as const, ms }),
		(error: unknown) => ({ ok: false as const, error })
	);
	return { before, ran, polls, settled };
}

/** awaits every started commit; the first rejected one is returned so the job retries from it */
async function settleCommit(pipe: Pipe): Promise<{ flight: InFlight; error: unknown } | undefined> {
	for (const flight of pipe.flights.splice(0)) {
		const done = await flight.settled;
		if (!done.ok) return { flight, error: done.error };
		flight.ran.report.phases.commitMs = done.ms;
	}
	return undefined;
}

/** the lost path for a commit that did not land: the job retries from the checkpoint its slice started from */
function lostFromCommit(
	site: SitePhpDurableObject,
	flight: InFlight,
	error: unknown,
	steps: number
): StepOutcome {
	const { before } = flight;
	site.dropInterpreter();
	keelStats.chainLost = (keelStats.chainLost ?? 0) + 1;
	keelTrace(site, 'slice-retry', {
		error: errorMessage(error),
		index: before.next,
		paged: false,
		lost: before.attempt?.lost ?? 0
	});
	const job: StepJob = {
		...before,
		attempt: retryAttempt(
			before.attempt ?? { k: (before.cont?.slices ?? 0) + 1, polls: flight.polls, lost: 0 },
			undefined,
			error
		)
	};
	site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
	return { state: 'more', job, steps, why: 'lost' };
}

/** the reply a poll gets for a job that ended with a named reason */
function failureReply(failure: { reason: ContReason; detail: string }): Payload {
	return {
		ok: false,
		error: `the job cannot continue (${failure.reason}): ${failure.detail}`,
		reason: failure.reason,
		detail: failure.detail
	};
}

/** what a caller asks of one advance; `rowCap` ends the job `row-cap` once it has written more rows than this */
export interface StepOptions {
	/** the operation a trace line names, such as `enable` or `container` */
	kind?: string;
	/** the route a render job serves, named on each slice-end trace line */
	path?: string;
	/** fields the job-end trace line adds; called only when tracing is on */
	endTrace?: () => Record<string, unknown>;
	acceptAny?: boolean;
	startPaged?: boolean;
	rowCap?: number;
	/** @internal a spec's stand-in for the slice runner, so the progress verdicts run without PHP */
	continued?: typeof runContinued;
}

/** runs one invocation of a job under the object's lease, or answers `busy` and touches nothing */
export async function advanceStepJob(
	site: SitePhpDurableObject,
	name: string,
	plan: () => Promise<string[]>,
	fragment: (step: string) => string,
	prepare?: string,
	options?: StepOptions
): Promise<StepOutcome> {
	// before the lease: the paged image's fetch and rows are never written inside a slice
	await primePagedImage(site);
	const lease = acquireLease(site);
	if (!lease) {
		keelTrace(site, 'lease-busy', {});
		return { state: 'busy' };
	}
	try {
		const slice = () =>
			runAsHolder(lease, () => runStepJob(site, name, plan, fragment, prepare, options));
		if (!admissionOn(site.env)) return await slice();
		// the lease is ours, so a slice of this job still holding the slot is a dead one (a wall kill
		// skips its `finally`); freed here, before the wait, never from inside the slice it would free
		if (reclaimAdmission(`slice:${name}`)) keelTrace(site, 'admission-reclaimed', {});
		// the lease is taken first so two waiting slices of one object cannot queue behind each other
		const admission = await admit(`slice:${name}`, slice, {
			waitMs: admissionWaitMs(site.env),
			owner: site.ctx.id.toString()
		});
		if (admission.admitted) return admission.value;
		keelTrace(site, 'admission-busy', { waitedMs: admission.waitedMs });
		return { state: 'busy' };
	} finally {
		endLiveChain(site);
		const dropped = releaseLease(site, lease);
		if (dropped !== undefined) keelTrace(site, 'php-drop-performed', { caller: dropped });
	}
}

/**
 * Runs the steps of a job one slice at a time until it ends, the PHP time budget is spent, or the
 * interpreter has grown past its recycle line.
 *
 * Each step is one `run()` with a checkpoint hook: the step's writes and the job's `next` commit in
 * one transaction, so a reset between steps repeats nothing and skips nothing. The interpreter
 * stays between steps of one invocation; when `oversized()` says it should go, the invocation ends
 * with `more` and the next one boots a fresh interpreter, because a drop and a boot cannot share an
 * invocation (the dropped memory is still charged until it is collected). A step keeps the phase
 * its caller is in: the enable route is an owner phase, so the serving cap does not apply (a
 * kernel boot alone reached 95.8 MiB of a 96 MiB cap on a large module site). A step a cap does
 * refuse is rolled back and reported `refused`; a step that reports `ok: false` is rolled back and
 * reported `failed`. The job survives both, so a poll retries from the same step.
 *
 * @param name - the key of the job
 * @param plan - the steps, asked for only when no job is stored
 * @param fragment - the PHP one step runs
 * @param prepare - PHP a first slice on a fresh paged interpreter runs before the step, the way the
 *   caller prepared the flat interpreter the step would otherwise have found resident
 * @param options - `acceptAny` takes a step's reply without `ok: true` as its result (a render's reply)
 */
async function runStepJob(
	site: SitePhpDurableObject,
	name: string,
	plan: () => Promise<string[]>,
	fragment: (step: string) => string,
	prepare?: string,
	options?: StepOptions
): Promise<StepOutcome> {
	const kind = options?.kind ?? 'job';
	const startRows = site.rowsSinceFlush ?? 0;
	const stored = readStepJob(site, name);
	keelTrace(site, 'job-start', {
		name,
		kind,
		steps: stored?.plan.length ?? null,
		next: stored?.next ?? 0,
		rows: startRows
	});
	const outcome = await runStepSlices(site, name, plan, fragment, prepare, options);
	keelTrace(site, 'job-end', {
		name,
		kind,
		state: outcome.state,
		steps: 'steps' in outcome ? outcome.steps : 0,
		next: 'job' in outcome ? outcome.job.next : null,
		rows: (site.rowsSinceFlush ?? 0) - startRows,
		...(options?.endTrace !== undefined && keelTraceOn(site.env) ? options.endTrace() : {})
	});
	return outcome;
}

/** the slices of one invocation of a job; {@link runStepJob} traces what they did */
async function runStepSlices(
	site: SitePhpDurableObject,
	name: string,
	plan: () => Promise<string[]>,
	fragment: (step: string) => string,
	prepare?: string,
	options?: StepOptions
): Promise<StepOutcome> {
	const pipe: Pipe = carriedCommits.get(site) ?? { flights: [] };
	carriedCommits.delete(site);
	let outcome: StepOutcome;
	try {
		outcome = await runSliceLoop(site, name, plan, fragment, prepare, options, pipe);
	} catch (e) {
		await settleCommit(pipe);
		throw e;
	}
	if (
		chainNowaitOn(site.env) &&
		pipe.flights.length > 0 &&
		outcome.state === 'more' &&
		outcome.why === 'continuation'
	) {
		carriedCommits.set(site, pipe);
		return outcome;
	}
	const late = await settleCommit(pipe);
	if (late === undefined) return outcome;
	return lostFromCommit(site, late.flight, late.error, 'steps' in outcome ? outcome.steps : 0);
}

/** the loop of {@link runStepSlices}; a chain's mid-run commit is left in `pipe` for the caller to settle */
async function runSliceLoop(
	site: SitePhpDurableObject,
	name: string,
	plan: () => Promise<string[]>,
	fragment: (step: string) => string,
	prepare: string | undefined,
	options: StepOptions | undefined,
	pipe: Pipe
): Promise<StepOutcome> {
	let job = readStepJob(site, name);
	if (!job) {
		const planned = await plan();
		// a step's name goes into PHP, so a plan with anything else in it never runs
		if (!isModuleName(name) || !planned.every(isModuleName)) throw new InvalidStepName();
		job = {
			name,
			plan: planned,
			next: 0,
			startedAt: site.nowMs(),
			// N7: a job for a route that refused before starts paged, so it never boots flat
			...(options?.startPaged ? { paged: 0 } : {}),
			...(options?.rowCap !== undefined ? { rowsAt: site.rowsSinceFlush ?? 0 } : {})
		};
		site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
	}
	if (job.failure) return { state: 'failed', job, steps: 0, reply: failureReply(job.failure) };
	const budget = stepBudgetMs(site.env);
	// an open chain finishes whatever the lever says now; the lever decides only new cuts
	const armed = continuationEnabled(site.env) || job.cont !== undefined;
	let polls = continuationPolls(site.env, budget);
	if (armed && job.attempt) {
		// the slice that wrote this attempt never committed: it was killed, so the next runs shorter
		const lost = job.attempt.lost + 1;
		const lostTotal = (job.lostTotal ?? 0) + 1;
		const totals = (site.continuation ??= {
			cuts: 0,
			resumes: 0,
			finished: 0,
			lost: 0,
			failed: 0
		});
		totals.lost += 1;
		// N4: an attempt that overran retries at full frames
		// an overrun now ends in an abort, which discards the `overran` the slice wrote, so a loss in the
		// run phase counts as one
		const attempt = job.attempt as { overran?: boolean; phase?: string };
		site.keelOverran =
			site.keelOverran === true || attempt.overran === true || attempt.phase === 'run';
		keelTrace(site, 'slice-lost', {
			lost,
			next: job.next,
			paged: job.paged ?? null,
			phase: (job.attempt as { phase?: string }).phase ?? null
		});
		if (lost > MAX_LOST_SLICES) {
			return endFailed(
				site,
				job,
				0,
				'slice-lost',
				`${lost - 1} slices in a row did not commit`
			);
		}
		// a commit resets `lost`, so a claim that creeps forward between losses is bounded by its total
		if (options?.kind === 'claim' && lostTotal >= CLAIM_MAX_LOST_TOTAL) {
			return endFailed(
				site,
				job,
				0,
				'slice-lost',
				`the claim's setup ran out of memory after ${lostTotal} lost slices; send the claim again`
			);
		}
		const pagedRetry =
			String(site.env?.KEEL_PAGED_BUDGET ?? '') === '1' &&
			(job.cont?.paged !== undefined ||
				job.paged === job.next ||
				elasticTrigger(site.env) === 'always');
		const frames = job.cont?.paged?.frames ?? elasticConfig(site.env)?.frames ?? 0;
		polls = pagedRetry
			? halvedPagedPolls(job.attempt.polls, frames, site.env)
			: halvedPolls(job.attempt.polls);
		job = { ...job, attempt: { ...job.attempt, lost }, lostTotal };
		// a flat compile that was killed once runs paged, since alarm work is never growth-refused
		if (
			(options?.kind === 'container' || options?.kind === 'flush') &&
			elasticTrigger(site.env) !== 'off'
		) {
			// a flat checkpoint cannot move to the paged interpreter, and resuming it is what died;
			// both steps may run again from the start
			if (job.cont && !job.cont.paged) {
				retireCheckpoints(site, flatCheckpointTables());
				job = { ...job, cont: undefined };
			}
			job = { ...job, paged: job.paged ?? job.next };
		}
	}
	// unsaved pages lived in the invocation that cut them; a new one starts the step over
	if (job.cont?.unsaved) job = { ...job, cont: undefined };
	let spent = 0;
	let steps = 0;
	let last: Payload | undefined;
	// a chain runs cut slices back to back; its commits are deferred and confirmed once, at the chain's end
	const chaining = chainSlicesOn(site.env);
	const chainStartedAt = Date.now();
	let chainRun = 0;
	let boost = 1;
	let spanPolls = 0;
	let unconfirmedBytes = 0;
	// a commit carried from the last invocation is still unconfirmed when this one's first slice runs
	let unconfirmed: boolean = pipe.flights.length > 0;
	while (job.next < job.plan.length) {
		if (
			options?.rowCap !== undefined &&
			job.rowsAt !== undefined &&
			(site.rowsSinceFlush ?? 0) - job.rowsAt > options.rowCap
		) {
			keelStats.rowCapFailures += 1;
			return endFailed(
				site,
				job,
				steps,
				'row-cap',
				`the job wrote more than ${options.rowCap} rows`
			);
		}
		if (steps > 0 && spent >= budget)
			return { state: 'more', job, steps, why: 'budget', reply: last };
		if (steps > 0 && site.oversized())
			return { state: 'more', job, steps, why: 'memory', reply: last };
		if (steps > 0 && armed && polls <= 0)
			return { state: 'more', job, steps, why: 'budget', reply: last };
		const step = job.plan[job.next]!;
		const index = job.next;
		const before = job;
		// the step's reply commits with its cursor; a checkpoint that outlived the step goes with it
		const finish = (program: string) => {
			const reply = parseJsonReply(program);
			if (!options?.acceptAny && reply['ok'] !== true) throw new StepFailed(reply);
			// hostCalls is cumulative for the interpreter, so a step's cost is the difference
			if (reply['counters'] !== undefined) {
				keelTrace(site, 'flush-step', {
					step,
					index,
					counters: reply['counters'],
					hostCalls: site.crossings?.total ?? null,
					bridge: site.crossings?.bytes ?? null
				});
			}
			last = reply;
			const added = Array.isArray(reply['added']) ? (reply['added'] as string[]) : [];
			if (before.cont) retireCheckpoints(site, flatCheckpointTables());
			job = {
				...before,
				next: index + 1,
				added: [...(before.added ?? []), ...added],
				cont: undefined,
				attempt: undefined,
				// a job started paged stays paged through its steps; a refused step still escalates alone
				paged: options?.startPaged ? index + 1 : undefined
			};
			site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
		};
		// a paged chain finishes paged even when the trigger is off now; the trigger decides new ones
		const trigger = elasticTrigger(site.env);
		const pagedConfig =
			site.elasticArm && (trigger !== 'off' || before.cont?.paged)
				? elasticConfig(site.env)
				: undefined;
		const runPaged =
			pagedConfig !== undefined &&
			(trigger === 'always' || before.paged === index || before.cont?.paged !== undefined);
		const pagedBudget = runPaged && String(site.env?.KEEL_PAGED_BUDGET ?? '') === '1';
		const invocationPolls = polls;
		const sliceChained = chainRun > 0;
		if (sliceChained) polls = Math.min(polls, chainPolls(site.env));
		const basePolls = polls;
		const retry = before.attempt !== undefined;
		if (pagedBudget) polls = pagedPolls(polls, retry, pagedConfig.frames, site.env);
		// the enable route is an owner phase, so the growth cap is off for it and nothing would be
		// refused; under `refusal` a first flat attempt runs with the cap on, so what it refuses is paged
		const exemptWas =
			trigger === 'refusal' &&
			pagedConfig !== undefined &&
			!runPaged &&
			(site.growthExempt ?? 0) > 0
				? site.growthExempt
				: undefined;
		if (exemptWas !== undefined) {
			site.growthExempt = 0;
			syncGrowthCap(site);
		}
		const slicePolls = polls;
		const sliceFrom = Date.now();
		try {
			const ran: ContinuedResult | undefined =
				armed && before.plain !== index
					? await (options?.continued ?? runContinued)(site, {
							fragment: fragment(step),
							polls,
							paged: runPaged ? pagedFor(pagedConfig, before.cont) : undefined,
							...(before.cont?.escalated ? { escalated: true as const } : {}),
							pollsFor: pagedBudget
								? (frames) => pagedPolls(basePolls, retry, frames, site.env)
								: undefined,
							prepare,
							cont: before.cont,
							jobTrace: {
								kind: options?.kind ?? null,
								path: options?.path ?? null,
								startedAt: job.startedAt,
								step: index
							},
							deferCommit: chaining,
							keep: chaining,
							// only a render: it has no writes that a restart from the top would repeat badly
							...(chaining && options?.kind === 'render' ? { deferSave: true } : {}),
							...(unconfirmed ? { unconfirmed: true as const } : {}),
							...(runPaged && boost > 1 ? { boost } : {}),
							// a pinned render is only worth it run to its end, with no cut to save
							...(runPaged &&
							options?.kind === 'render' &&
							Number(site.env.KEEL_PIN_MIB) > 0
								? { whole: true }
								: {}),
							attempt: {
								k: (before.cont?.slices ?? 0) + 1,
								polls,
								lost: before.attempt?.lost ?? 0
							},
							markAttempt: (attempt, phase = 'boot', notes) =>
								writeAttemptMarker(site, before, attempt, phase, notes),
							onFinish: finish,
							onCut: (cont) => {
								job = { ...before, cont, attempt: undefined };
								site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
							},
							onNoState: (program) => {
								throw new StepFailed(parseJsonReply(program));
							}
						})
					: undefined;
			if (ran === undefined) {
				// the cursor write holds a lock that times out at 30 s; commit it before a long turn
				await site.storage.sync();
				await site.run(fragment(step), (out) => finish(out));
			} else if (ran.state === 'cut') {
				site.contOpen = true;
				// a slice that ran no PHP is a cut with nothing done; see stallVerdict
				const stall = stallVerdict(
					{ idle: before.cont?.idle ?? 0, escalated: before.cont?.escalated },
					ran.report.faults === undefined || ran.report.faults > 0,
					noProgressSlices(site.env)
				);
				const escalated =
					before.cont?.escalated || stall.action === 'escalate'
						? (true as const)
						: undefined;
				const counted = { idle: stall.idle, ...(escalated ? { escalated } : {}) };
				let cont: ContRecord = { ...ran.cont, ...counted };
				if (stall.idle > 0) {
					keelStats.noProgress += 1;
					keelTrace(site, 'no-progress', {
						slice: ran.report.slice,
						idle: stall.idle,
						faults: ran.report.faults ?? null,
						frames: cont.paged?.frames ?? null
					});
				}
				if (stall.action === 'fail') {
					const late = await settleCommit(pipe);
					if (late !== undefined)
						return lostFromCommit(site, late.flight, late.error, steps);
					await confirmSlice(site, ran, 'stall');
					keelStats.noProgressFailures += 1;
					return endFailed(
						site,
						{ ...job, cont },
						steps,
						'no-progress',
						`${stall.idle} cut slices in a row ran no PHP, the last at slice ${ran.report.slice}, after escalation`
					);
				}
				if (stall.action === 'escalate') {
					keelStats.noProgressEscalations += 1;
					keelTrace(site, 'no-progress-escalate', {
						slice: ran.report.slice,
						frames: cont.paged?.frames ?? null
					});
				}
				if (chaining) {
					chainRun += 1;
					unconfirmedBytes += ran.report.bytes;
					spanPolls += ran.report.polls;
					spent += ran.report.phases.sliceMs;
					polls = invocationPolls;
					// the clock is frozen across PHP; yield once so the elapsed wall includes its CPU
					await refreshClock();
					boost = nextSliceBoost(boost, Date.now() - sliceFrom);
					const end = chainStop(site, {
						wallMs: Date.now() - chainStartedAt,
						chainRun,
						spent,
						budget,
						unconfirmedBytes,
						idle: stall.idle,
						rowCapHit:
							options?.rowCap !== undefined &&
							job.rowsAt !== undefined &&
							(site.rowsSinceFlush ?? 0) - job.rowsAt > options.rowCap
					});
					if (end === undefined) {
						const refused: boolean = ran.report.refusals >= chainRefusals(site.env);
						const confirm: boolean =
							refused ||
							spanPolls + Math.min(polls, chainPolls(site.env)) >
								chainSpanPolls(site.env);
						if (confirm) {
							// no wait: the chain's end checks every commit before it answers
							const flight = startCommit(
								site,
								ran,
								before,
								slicePolls,
								refused ? 'refusals' : 'span'
							);
							if (flight !== undefined) pipe.flights.push(flight);
							spanPolls = 0;
							unconfirmedBytes = 0;
						} else {
							keelStats.chained = (keelStats.chained ?? 0) + 1;
						}
						unconfirmed = true;
						job = { ...job, cont };
						site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
						keelTrace(site, 'chain-continue', {
							chain: chainRun,
							spanPolls,
							confirmed: confirm
						});
						continue;
					}
					const late = await settleCommit(pipe);
					if (late !== undefined)
						return lostFromCommit(site, late.flight, late.error, steps);
					// the chain ends here, so the pages a deferred save left in memory go down now
					if (ran.save !== undefined) cont = { ...ran.save(), ...counted };
					// the next invocation's chain end settles this commit
					if (chainNowaitOn(site.env)) {
						const flight = startCommit(site, ran, before, slicePolls, end);
						if (flight !== undefined) pipe.flights.push(flight);
					} else await confirmSlice(site, ran, end);
				}
				job = { ...job, cont };
				site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
				return {
					state: 'more',
					job,
					steps,
					why: 'continuation',
					slice: ran.report,
					reply: last
				};
			} else {
				const late = await settleCommit(pipe);
				if (late !== undefined) return lostFromCommit(site, late.flight, late.error, steps);
				await confirmSlice(site, ran, 'finished');
				chainRun = 0;
				spanPolls = 0;
				unconfirmedBytes = 0;
				unconfirmed = false;
				polls = (sliceChained ? invocationPolls : polls) - ran.report.polls;
				// a paged step leaves no interpreter, and a boot cannot share its invocation with a drop
				if (ran.paged && job.next < job.plan.length) {
					site.contOpen = false;
					return { state: 'more', job, steps: steps + 1, why: 'memory', reply: last };
				}
			}
		} catch (e) {
			site.contOpen = undefined;
			if (e instanceof GrowthRefused) {
				// the refused step rolled back whole, so it can run again on the paged interpreter
				if (
					trigger === 'refusal' &&
					pagedConfig &&
					!before.cont &&
					before.paged !== index
				) {
					keelTrace(site, 'flat-refused', { index, refusal: e.refusal ?? null });
					job = { ...before, paged: index, attempt: undefined };
					site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
					site.dropInterpreter();
					return { state: 'more', job, steps, why: 'memory', reply: last };
				}
				leaveJob(site, before);
				return { state: 'refused', job: before, steps, step, error: e };
			}
			// only a step that ran as a slice has the lost-slice count that bounds this
			if (armed && before.plain !== index && isLostSlice(e)) {
				site.dropInterpreter();
				if (chainRun > 0) keelStats.chainLost = (keelStats.chainLost ?? 0) + 1;
				keelTrace(site, 'slice-retry', {
					error: errorMessage(e),
					index,
					paged: runPaged,
					lost: before.attempt?.lost ?? 0
				});
				// the slice's own marker holds the phase it reached; keep it
				const marker = readStepJob(site, name)?.attempt;
				job = {
					...before,
					attempt: retryAttempt(
						before.attempt ?? { k: (before.cont?.slices ?? 0) + 1, polls, lost: 0 },
						marker,
						e
					)
				};
				// G26: an overrun has left up to twice the budget pending, and committing it is what timed out
				// in run L (127 and 144 MiB, 27 to 33 s). Deleting it in the same transaction does not shrink
				// the commit (lab 14), so reset the object: the platform discards the uncommitted writes and
				// retries the alarm. The marker from the slice start says `run`, which the lost path reads.
				if (e instanceof SliceOverrun && site.env?.KEEL_OVERRUN_ABORT !== '0') {
					keelTrace(site, 'overrun-abort', { index, lost: before.attempt?.lost ?? 0 });
					site.ctx.abort('keel: slice-overrun, pending writes discarded');
				}
				site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
				return { state: 'more', job, steps, why: 'lost', reply: last };
			}
			// the step rolled back under a live interpreter that did not: it goes
			site.dropInterpreter();
			// a first slice whose changed files outgrow the carry cap is refused like an unnameable handle
			const firstRefusal =
				before.cont === undefined &&
				(e instanceof CutRefused ||
					(e instanceof ContinuationFailed && e.reason === 'fs-carry'));
			if (e instanceof ContinuationFailed && !firstRefusal)
				return endFailed(site, before, steps, e.reason, e.message);
			if (e instanceof CutRefused && !firstRefusal)
				return endFailed(site, before, steps, e.reason, e.message);
			if (firstRefusal) {
				keelTrace(site, 'first-cut-refused', { error: errorMessage(e) });
				// the first slice rolled back whole; the step runs to its end, as it did before cuts
				job = { ...before, plain: index, attempt: undefined };
				site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
				return { state: 'more', job, steps, why: 'budget', reply: last };
			}
			if (e instanceof StepFailed) {
				keelTrace(site, 'step-failed', { reply: JSON.stringify(e.reply).slice(0, 600) });
				leaveJob(site, before);
				return { state: 'failed', job: before, steps, reply: e.reply };
			}
			throw e;
		} finally {
			if (exemptWas !== undefined) {
				site.growthExempt = exemptWas;
				syncGrowthCap(site);
			}
		}
		site.contOpen = false;
		steps += 1;
		spent += Math.max(site.php?.php.clock?.runMs() ?? 0, stepFloorMs(site.env));
	}
	return { state: 'done', job, steps, reply: last };
}

/** the paged config a slice runs on; an escalated job runs on raised frames for the rest of its life */
function pagedFor(config: ElasticConfig, cont: ContRecord | undefined): ElasticConfig {
	return cont?.escalated ? { ...config, frames: escalatedFrames(config.frames) } : config;
}

/** writes the job back without the attempt, for an invocation that ended by itself and not by a kill */
function leaveJob(site: SitePhpDurableObject, job: StepJob): void {
	if (job.attempt === undefined) return;
	site.metaSet(STEP_JOB_KEY, JSON.stringify({ ...job, attempt: undefined }));
}

/** ends a job with a named reason: the checkpoint rows go, the rows the finished slices wrote stay */
function endFailed(
	site: SitePhpDurableObject,
	job: StepJob,
	steps: number,
	reason: ContReason,
	detail: string
): StepOutcome {
	// Q4: a paged chain that failed leaves its arena and its routes; hold flat boots site-wide for a while
	if (job.paged !== undefined || job.cont !== undefined) startFlatCooldown(site);
	const failure = { reason, detail };
	keelTrace(site, 'job-failed', { reason, detail, next: job.next });
	const ended: StepJob = { ...job, cont: undefined, attempt: undefined, failure };
	site.storage.transactionSync(() => {
		pruneCheckpoints(site);
		site.metaSet(STEP_JOB_KEY, JSON.stringify(ended));
	});
	site.contOpen = false;
	const totals = (site.continuation ??= { cuts: 0, resumes: 0, finished: 0, lost: 0, failed: 0 });
	totals.failed += 1;
	return { state: 'failed', job: ended, steps, reply: failureReply(failure) };
}
