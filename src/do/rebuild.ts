import { UPDB_FLUSH_STEPS, updbUnit } from '../drupal/php/updb';
import type { SiteEnv } from '../env';
import { DRIVER_DIGEST } from '../ops/driver-digest';
import { DRIVER_DIGEST_KEY, enabledModules } from '../ops/reconcile';
import { FIRST_RUN_KEY } from '../ops/setup-page';
import { isNavigation, warmingResponse } from '../ops/warm/page';
import type { SitePhpDurableObject } from '../site-do';
import {
	CLAIM_BOOT_PHP,
	PACK_MODULE_INSTALL_PHP,
	REBUILD_CLAIM_INSTALL_PHP,
	REBUILD_CONTAINER_PHP
} from '../site/generated/assets';
import { FIBER_SHIM } from '../site/shims/fiber-shim';
import { HOST_HELPERS } from '../site/shims/host-helpers';
import { cmsOf } from '../util/cms';
import { errorMessage } from '../util/errors';
import { phpRender } from '../util/php';
import { firstRow } from '../util/sql';
import { abandonCompileLane, containerLaneOn, laneCompileStep } from './compile-lane';
import { clearContainerDrop, containerDropPending, markContainerDrop } from './container-drop';
import { GROWTH_REFUSED_HEADER } from './growth/cap';
import { heavyRoutesOn, platformKilled } from './heavy-routes';
import { holdBudgetMs, holdWhile } from './hold';
import { REBUILD_LAST_KEY, REBUILD_STREAK_KEY, STEP_JOB_KEY } from './keys';
import { updbActive } from './reconcile';
import { nextRestartStreak, rebuildRestarts, rebuildRowCap, restartLoop } from './slice-budget';
import {
	abandonStepJob,
	abandonStepJobStaged,
	advanceStepJob,
	clearStepJob,
	elasticTrigger,
	readStepJob,
	type StepJob,
	type StepOutcome
} from './stepper';
import type { Payload, Row } from './types';

/** the stepped job that compiles the container, or runs a cache flush; one slot, shared with a module enable */
export const REBUILD_JOB = 'cfw_rebuild';

/** the one step of a container rebuild; a flush runs core's eleven steps, the container among them */
export const REBUILD_STEP = 'rebuild_container';

/** the one step of a claim's module install; the install reboots the kernel, which compiles and stores the container */
export const CLAIM_STEP = 'claim_install';

/** the driver module a claim enables; `enabledModules` must list it and drupflare for the install to be owed */
const DRIVER_MODULE = 'cfw_do_sqlite';

/** what a rebuild job does: compile the container alone, flush every cache and rebuild, or install a claim's modules */
export type RebuildKind = 'container' | 'flush' | 'claim';

/** the PHP that compiles the container as its own run and checks it was stored */
const REBUILD_CONTAINER = phpRender(REBUILD_CONTAINER_PHP, { FIBER_SHIM, HOST_HELPERS });

/** the PHP that boots the kernel and runs the claim's module install as its own run */
const CLAIM_INSTALL = phpRender(REBUILD_CLAIM_INSTALL_PHP, {
	FIBER_SHIM,
	HOST_HELPERS,
	CLAIM_BOOT: CLAIM_BOOT_PHP,
	MODULE_INSTALL: PACK_MODULE_INSTALL_PHP
});

/** the steps of each kind, in order */
export const REBUILD_PLANS: Record<RebuildKind, string[]> = {
	container: [REBUILD_STEP],
	flush: [...UPDB_FLUSH_STEPS],
	claim: [CLAIM_STEP]
};

/** whether the container rebuild and the flush run as stepped jobs; off unless `REBUILD_STEPPED=1` */
export function rebuildStepped(env: SiteEnv | undefined): boolean {
	return String(env?.REBUILD_STEPPED ?? '') === '1';
}

/** the PHP of one step of a rebuild job */
export function rebuildFragment(step: string): string {
	if (step === CLAIM_STEP) return CLAIM_INSTALL;
	return step === REBUILD_STEP ? REBUILD_CONTAINER : updbUnit({ kind: 'flush', step });
}

/** what a job that finished with the container still missing leaves in `rebuild_last`, for `/serve-stats` */
export interface ContainerDiag {
	/** the compile step's reply: whether it saw a row, how many, and the path it took */
	reply: { ok: unknown; rows: unknown; path: unknown };
	/** the host's own count of `cache_container` when the job finished, or null when the table is absent */
	hostRows: number | null;
	/** the driver digest the site recorded, against the one this pack ships */
	driverDigest: string | null;
	expectedDigest: string;
	paged: boolean;
	/** the epoch of the last checkpoint before the finishing slice, or null when the job never cut */
	contEpoch: number | null;
	/** rows the job wrote, or null when the job carried no starting count */
	rowsWritten: number | null;
}

/** the facts a finished job reads, so `containerDiag` can decide and shape without a site */
export interface DoneFacts {
	missing: boolean;
	hostRows: number | null;
	reply: Payload | undefined;
	driverDigest: string | null;
	paged: boolean;
	contEpoch: number | null;
	rowsWritten: number | null;
}

/** the diagnostic for a finished job whose container is still missing; undefined when it is not */
export function containerDiag(facts: DoneFacts): ContainerDiag | undefined {
	if (!facts.missing) return undefined;
	return {
		reply: {
			ok: facts.reply?.['ok'] ?? null,
			rows: facts.reply?.['rows'] ?? null,
			path: facts.reply?.['path'] ?? null
		},
		hostRows: facts.hostRows,
		driverDigest: facts.driverDigest,
		expectedDigest: DRIVER_DIGEST,
		paged: facts.paged,
		contEpoch: facts.contEpoch,
		rowsWritten: facts.rowsWritten
	};
}

/** the host's count of `cache_container`, or null when the table does not exist yet */
export function cacheContainerRows(site: SitePhpDurableObject): number | null {
	try {
		const row = firstRow(
			site.sql.exec<Row<{ n: number }>>('SELECT COUNT(*) AS n FROM cache_container')
		);
		return Number(row?.n ?? 0);
	} catch {
		return null;
	}
}

/** the stored rebuild job, or undefined */
export function rebuildJob(site: SitePhpDurableObject): StepJob | undefined {
	return readStepJob(site, REBUILD_JOB);
}

/** whether a rebuild job is stored, so a request that needs the container must wait for it */
export function rebuildOpen(site: SitePhpDurableObject): boolean {
	return rebuildStepped(site.env) && rebuildJob(site) !== undefined;
}

/** how the last rebuild ended, or undefined when none has */
export function lastRebuild(site: SitePhpDurableObject): Payload | undefined {
	try {
		const raw = site.metaGet(REBUILD_LAST_KEY);
		return raw === null ? undefined : (JSON.parse(raw) as Payload);
	} catch {
		return undefined;
	}
}

/**
 * Whether the stored container is owed a rebuild job: none is stored, or a drop is recorded that no
 * job has started for. A stored container still serves while it is owed (see `renderHeld`). After
 * a failed rebuild this stays false, so a site that cannot page keeps the behaviour it had;
 * `/__rebuild` clears the failure.
 */
export function containerOwed(site: SitePhpDurableObject): boolean {
	if (!rebuildStepped(site.env) || cmsOf(site.env) !== 'drupal') return false;
	const last = lastRebuild(site);
	if (last && last['state'] !== 'done') return false;
	if (restartsExhausted(site)) return false;
	return site.containerMissing() || containerDropPending(site);
}

/** whether the stored rebuild job compiles the container alone, so a stored container can serve beside it */
export function rebuildCompilesOnly(job: StepJob | undefined): boolean {
	return job !== undefined && job.plan.length === 1 && job.plan[0] === REBUILD_STEP;
}

/**
 * Whether a render answers 503 now. A claim or a flush holds renders for its whole run. A container
 * job holds them only on an unclaimed site with no stored container: a stored one serves while the
 * job replaces it, and a claimed site with none compiles on the request. A stored container whose recorded driver digest is another driver's is held until
 * reconcile rewrites the digest; an unrecorded digest is not held, because a site that predates the
 * record compiled its row on the driver it runs. Reads no PHP.
 */
export function renderHeld(site: SitePhpDurableObject): boolean {
	if (!rebuildStepped(site.env) || cmsOf(site.env) !== 'drupal') return false;
	const job = rebuildJob(site);
	if (job !== undefined && !rebuildCompilesOnly(job)) return true;
	if (site.containerMissing()) return job !== undefined && site.metaGet(FIRST_RUN_KEY) === null;
	const recorded = site.metaGet(DRIVER_DIGEST_KEY);
	return recorded !== null && recorded !== DRIVER_DIGEST;
}

/** the rebuild jobs in a row that finished with the container still missing */
export function rebuildStreak(site: SitePhpDurableObject): number {
	return Number(site.metaGet(REBUILD_STREAK_KEY) ?? 0) || 0;
}

/**
 * Whether the restart streak has reached `KEEL_REBUILD_RESTARTS`. The first call that sees it records
 * `rebuild_last` as failed with `restart-loop`, so a later poll reads the same reason.
 */
export function restartsExhausted(site: SitePhpDurableObject): boolean {
	if (!restartLoop(rebuildStreak(site), rebuildRestarts(site.env))) return false;
	const last = lastRebuild(site);
	if (last?.['state'] !== 'failed' || last['reason'] !== 'restart-loop')
		site.metaSet(
			REBUILD_LAST_KEY,
			JSON.stringify({
				state: 'failed',
				kind: 'container',
				at: site.nowMs(),
				reason: 'restart-loop',
				error: `${rebuildStreak(site)} rebuild jobs finished with the container still missing`,
				...(last?.['diag'] !== undefined ? { diag: last['diag'] } : {})
			})
		);
	return true;
}

/**
 * Whether a claim still has to install the driver and drupflare. An unreadable module list is not
 * owed, which leaves the claim to run the install inline as it always did.
 */
export function claimInstallOwed(site: SitePhpDurableObject): boolean {
	const modules = enabledModules(site.sql);
	return (
		modules !== undefined && !(modules.includes(DRIVER_MODULE) && modules.includes('drupflare'))
	);
}

/**
 * The job a claim starts, or undefined when it can run inline. The install is the job when it is
 * owed, because its module reboot compiles the container; otherwise the container job when it is
 * owed. A claim that asks again retries a failed install, so a site that cannot page stays
 * unclaimed rather than compiling flat.
 */
/** whether a rebuild starts paged: every rebuild does once heavy routes are on */
function rebuildPagedFirst(site: SitePhpDurableObject): boolean {
	return heavyRoutesOn(site.env) && elasticTrigger(site.env) !== 'off';
}

export function claimRebuildKind(site: SitePhpDurableObject): RebuildKind | undefined {
	if (!rebuildStepped(site.env) || cmsOf(site.env) !== 'drupal') return undefined;
	if (claimInstallOwed(site)) {
		// a job that lost its slices dies reloading its checkpoints, so the next claim runs inline
		return claimLightPath(site) ? undefined : 'claim';
	}
	return containerOwed(site) ? 'container' : undefined;
}

/**
 * Whether the claim's install job lost its slices, so the claim runs inline on the light path: the
 * driver and drupflare are listed without `ModuleInstaller::install()`, and the container is dropped.
 */
export function claimLightPath(site: SitePhpDurableObject): boolean {
	const last = lastRebuild(site);
	return last?.['kind'] === 'claim' && last['reason'] === 'slice-lost';
}

/**
 * Ends the light path once a claim's answer says it listed both modules: the container is dropped for
 * a job to rebuild, and the slice-lost record goes, so the next claim waits for that job instead of
 * running inline. An answer without the light marker leaves the record as it was.
 */
export function endLightPath(site: SitePhpDurableObject, answer: Payload | undefined): void {
	const fixed = answer?.['packConsistency'];
	if (!Array.isArray(fixed) || !fixed.some((f) => String(f).startsWith('light:'))) return;
	markContainerDrop(site);
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_LAST_KEY);
}

/**
 * Stores a rebuild job that has run no step, so every request that needs the container answers 503
 * from now on. Refuses while another stepped job holds the slot.
 */
export function startRebuild(
	site: SitePhpDurableObject,
	kind: RebuildKind
): { ok: true; job: StepJob } | { ok: false; error: string } {
	const held = rebuildJob(site);
	if (held) return { ok: true, job: held };
	if (restartsExhausted(site)) return { ok: false, error: 'restart-loop' };
	// the update gate runs ahead of this job, so a job started under it never advances
	if (updbActive(site))
		return { ok: false, error: 'a database update is running; the rebuild waits for it' };
	if (site.metaGet(STEP_JOB_KEY) !== null) {
		return { ok: false, error: 'another stepped job is open; finish or abandon it first' };
	}
	const plan = REBUILD_PLANS[kind];
	// a later slice of a flat chain cannot move to the paged interpreter, so a refused step is
	// abandoned; the retry then starts on the paged one instead of walking into the same refusal
	const last = lastRebuild(site);
	const refusedBefore =
		(last?.['state'] === 'refused' &&
			last['step'] === plan[0] &&
			elasticTrigger(site.env) === 'refusal') ||
		rebuildPagedFirst(site) ||
		platformKilled(site);
	const job: StepJob = {
		name: REBUILD_JOB,
		plan,
		next: 0,
		startedAt: site.nowMs(),
		rowsAt: site.rowsSinceFlush ?? 0,
		...(refusedBefore ? { paged: 0 } : {})
	};
	site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_LAST_KEY);
	// a claim does not recompile the container, so a drop stays owed for the next container job
	if (kind !== 'claim') clearContainerDrop(site);
	site.contOpen = undefined;
	return { ok: true, job };
}

/** when an instance last armed the alarm from a hold, so a burst of holds writes storage once */
const lastHoldArm = new WeakMap<object, number>();

/** how long after an arm a hold leaves the alarm alone; a hold retries every few seconds */
const HOLD_REARM_MS = 5_000;

/**
 * Arms the alarm so a rebuild job the request started, or found owed, runs. Each arm is a storage
 * write, so it arms when no alarm is due within a second and not again within a few seconds of this
 * instance's last arm; an open job's alarm re-arms itself.
 */
export async function armRebuildAlarm(site: SitePhpDurableObject): Promise<void> {
	const now = site.nowMs();
	const due = site.alarmDueMs;
	const lastArm = lastHoldArm.get(site);
	if (
		(due === undefined || due <= now || due > now + 1) &&
		(lastArm === undefined || now - lastArm >= HOLD_REARM_MS)
	) {
		await site.setAlarmAt(now + 1, true);
		lastHoldArm.set(site, now);
	}
}

/**
 * The answer a route that boots a kernel gives while a rebuild job is stored, or right after it
 * starts one because the container is owed, so the compile runs as the job and not inline. Undefined
 * when the route may boot. `owed` is the kind the caller already worked out (a claim's install).
 *
 * A navigation gets the loading page as its first paint. Any other request is held for up to
 * `REBUILD_HOLD_MS` while the job runs (the alarm drives it), then answered again; a 503 remains
 * only where the wait ran out, and the job is still open.
 */
export async function holdForRebuild(
	site: SitePhpDurableObject,
	owed: RebuildKind | undefined = containerOwed(site) ? 'container' : undefined,
	request?: Request
): Promise<Response | undefined> {
	const first = await holdStep(site, owed, request);
	if (!isJobWait(first)) return first;
	await holdWhile(() => rebuildOpen(site) || updbActive(site), holdBudgetMs(site.env));
	return holdStep(site, owed, request);
}

/** waits out a stored job for a render: a navigation is not held, the loading page is its first paint */
export async function holdRender(site: SitePhpDurableObject, request: Request): Promise<void> {
	await holdWhile(
		() => rebuildOpen(site) || updbActive(site),
		isNavigation(request) ? 0 : holdBudgetMs(site.env)
	);
}

/** whether an answer is a job still running, which a held request may wait out */
function isJobWait(res: Response | undefined): boolean {
	return (
		res !== undefined &&
		res.status === 503 &&
		(res.headers.get('x-cfw-rebuild') === 'running' ||
			res.headers.get('x-cfw-rebuild') === 'waiting')
	);
}

/** the answer for a job that is still running: the loading page for a navigation, else a 503 to wait on */
function busyAnswer(
	request: Request | undefined,
	stage: 'installing' | 'rebuilding',
	body: Record<string, unknown>,
	state: 'running' | 'waiting',
	retry: number
): Response {
	if (isNavigation(request))
		return warmingResponse({
			stage,
			retryAfterSeconds: retry,
			request,
			headers: { 'x-cfw-rebuild': state }
		});
	return Response.json(body, {
		status: 503,
		headers: { 'retry-after': String(retry), 'x-cfw-rebuild': state }
	});
}

/** one look at the rebuild state, answered as the route would answer it */
async function holdStep(
	site: SitePhpDurableObject,
	owed: RebuildKind | undefined,
	request: Request | undefined
): Promise<Response | undefined> {
	const last = String(site.env?.KEEL_NO_FLAT_RETRY ?? '') === '1' ? lastRebuild(site) : undefined;
	if (
		last !== undefined &&
		last['state'] !== 'done' &&
		last['paged'] === true &&
		(owed === 'claim' || site.containerMissing())
	)
		return Response.json(
			{ ok: false, error: 'paged rebuild failed; abandon it before retrying' },
			{ status: 503, headers: { 'retry-after': '60', 'x-cfw-rebuild': 'failed' } }
		);
	// a failed install is answered once, or every poll starts another and the reason is never seen
	const failed = owed === 'claim' && !rebuildOpen(site) ? lastRebuild(site) : undefined;
	if (
		failed?.['state'] === 'failed' &&
		failed['kind'] === 'claim' &&
		failed['reported'] !== true
	) {
		site.metaSet(REBUILD_LAST_KEY, JSON.stringify({ ...failed, reported: true }));
		return Response.json(
			{
				ok: false,
				error: `the install failed: ${String(failed['error'] || failed['reason'])}`,
				how: 'send the claim again to retry'
			},
			{ status: 500, headers: { 'x-cfw-rebuild': 'failed' } }
		);
	}
	if (!rebuildOpen(site) && owed !== undefined && updbActive(site))
		return busyAnswer(
			request,
			'installing',
			{ ok: false, error: 'a database update is running; retry when it finishes' },
			'waiting',
			5
		);
	if (!rebuildOpen(site) && !(owed !== undefined && startRebuild(site, owed).ok))
		return undefined;
	await armRebuildAlarm(site);
	return busyAnswer(
		request,
		'rebuilding',
		{ ok: false, error: 'rebuilding', how: 'the container is being compiled; retry shortly' },
		'running',
		2
	);
}

/** what one advance of a rebuild job answers */
export interface RebuildAnswer {
	status: number;
	body: Payload;
	headers?: Record<string, string>;
	/** whether the job is still stored after this advance */
	open: boolean;
	/** another invocation held the object's lease; nothing was dropped or recorded */
	busy?: boolean;
}

/**
 * Runs one invocation of the rebuild job: the steps the budget allows, or one cut slice.
 *
 * It is the stepped runner a module enable uses, so a step runs flat first (under the growth cap
 * when `ELASTIC_TRIGGER=refusal`), a refused step re-runs on the paged interpreter with cuts, and a
 * step that cannot run at all rolls back whole. A job that ends refused or failed is abandoned and
 * recorded, which leaves the site as it was.
 */
export async function advanceRebuild(site: SitePhpDurableObject): Promise<RebuildAnswer> {
	const job = rebuildJob(site);
	if (!job) return { status: 200, body: { ok: true, idle: true }, open: false };
	const kind: RebuildKind =
		job.plan[0] === CLAIM_STEP ? 'claim' : job.plan.length === 1 ? 'container' : 'flush';
	let stepped: StepOutcome;
	const laned =
		kind === 'container' && job.laneTried !== true && containerLaneOn(site.env)
			? await laneCompileStep(site, job.compile)
			: undefined;
	if (laned?.state === 'more') {
		site.metaSet(STEP_JOB_KEY, JSON.stringify({ ...job, compile: laned.compile }));
		if (site.alarmDepth === 0) await armRebuildAlarm(site);
		return {
			status: 202,
			body: { ok: true, done: false, kind, lane: laned.reply, poll: '/__rebuild' },
			headers: { 'retry-after': '1' },
			open: true
		};
	}
	if (laned?.state === 'fallback') {
		await abandonCompileLane(site, job.compile);
		site.metaSet(STEP_JOB_KEY, JSON.stringify({ ...job, compile: undefined, laneTried: true }));
	}
	if (laned?.state === 'done') {
		stepped = { state: 'done', job, steps: 1, reply: laned.reply };
	} else {
		const prior = site.suppressBump;
		site.suppressBump = true;
		try {
			stepped = await advanceStepJob(
				site,
				REBUILD_JOB,
				async () => job.plan,
				rebuildFragment,
				undefined,
				{
					kind,
					startPaged: rebuildPagedFirst(site),
					rowCap: rebuildRowCap(site.env),
					endTrace: () => ({ missing: site.containerMissing() })
				}
			);
		} catch (e) {
			// a paged slice that threw (a spent spill budget, a failed restore) must not leave a job
			// that every request waits on and every poll repeats
			site.dropInterpreter();
			stepped = {
				state: 'failed',
				job,
				steps: 0,
				reply: { ok: false, error: errorMessage(e) }
			};
		} finally {
			site.suppressBump = prior;
		}
	}
	// nothing else drives a job a poll left open; an alarm firing re-arms its own chain
	if (site.alarmDepth === 0 && stepped.state === 'more') await armRebuildAlarm(site);
	if (stepped.state === 'busy') {
		return {
			status: 202,
			body: { ok: true, done: false, busy: true, poll: '/__rebuild' },
			headers: { 'retry-after': '2' },
			open: true,
			busy: true
		};
	}
	const at = site.nowMs();
	const paged =
		job.paged !== undefined ||
		job.cont?.paged !== undefined ||
		String(site.env?.ELASTIC_TRIGGER ?? '') === 'always';
	const pagedOutcome =
		String(site.env?.KEEL_NO_FLAT_RETRY ?? '') === '1' && paged ? { paged: true } : {};
	const progress = {
		job: REBUILD_JOB,
		kind,
		next: stepped.job.next,
		total: stepped.job.plan.length
	};
	if (stepped.state === 'done') {
		clearStepJob(site);
		// the stale kernel held the old container, and a flushed site's cached pages are stale
		site.php = undefined;
		const bump = kind === 'flush' ? site.bumpGeneration('flush', { arm: false }) : null;
		const missing = site.containerMissing();
		const diag = containerDiag({
			missing,
			hostRows: missing ? cacheContainerRows(site) : null,
			reply: stepped.reply,
			driverDigest: site.metaGet(DRIVER_DIGEST_KEY) ?? null,
			paged,
			contEpoch: job.cont?.epoch ?? null,
			rowsWritten: job.rowsAt !== undefined ? (site.rowsSinceFlush ?? 0) - job.rowsAt : null
		});
		site.metaSet(
			REBUILD_LAST_KEY,
			JSON.stringify({ state: 'done', kind, at, ...(diag ? { diag } : {}) })
		);
		site.metaSet(REBUILD_STREAK_KEY, String(nextRestartStreak(rebuildStreak(site), missing)));
		return {
			status: 200,
			body: { ...(stepped.reply ?? {}), ok: true, done: true, ...progress, bump },
			open: false
		};
	}
	if (stepped.state === 'more') {
		site.php = undefined;
		return {
			status: 202,
			body: {
				ok: true,
				done: false,
				...progress,
				why: stepped.why,
				...(stepped.slice ?? {}),
				poll: '/__rebuild'
			},
			headers: { 'retry-after': '1' },
			open: true
		};
	}
	const reason =
		stepped.state === 'refused'
			? `refused: ${stepped.step}`
			: `failed: ${String(stepped.reply['error'] ?? '')}`;
	// written before the job goes: a poll that lands while it is being abandoned reads this, or it
	// finds no job and no outcome and starts another
	site.metaSet(
		REBUILD_LAST_KEY,
		JSON.stringify(
			stepped.state === 'refused'
				? { state: 'refused', kind, at, step: stepped.step, ...pagedOutcome }
				: {
						state: 'failed',
						kind,
						at,
						...pagedOutcome,
						reason: stepped.reply['reason'],
						error: String(stepped.reply['error'] ?? '')
					}
		)
	);
	await abandonStepJobStaged(site, reason);
	// the drop path ends the run's db handle and releases its growth cap; the setter does neither
	site.dropInterpreter();
	site.php = undefined;
	if (stepped.state === 'refused') {
		return {
			status: 503,
			body: {
				ok: false,
				...progress,
				step: stepped.step,
				error: 'the step needs more memory than the site is allowed; nothing it did was saved',
				rolledBack: stepped.error.rolledBack
			},
			headers: { [GROWTH_REFUSED_HEADER]: '1' },
			open: false
		};
	}
	return { status: 500, body: { ...stepped.reply, ...progress }, open: false };
}

/** the owner's way out of a job that cannot continue: the job and any checkpoint go, committed rows stay */
export function abandonRebuild(site: SitePhpDurableObject): boolean {
	const held = rebuildJob(site) !== undefined;
	if (held) abandonStepJob(site, 'owner');
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_LAST_KEY);
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_STREAK_KEY);
	return held;
}
