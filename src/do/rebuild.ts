import { UPDB_FLUSH_STEPS, updbUnit } from '../drupal/php/updb';
import type { SiteEnv } from '../env';
import { enabledModules } from '../ops/reconcile';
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
import { GROWTH_REFUSED_HEADER } from './growth/cap';
import { heavyRoutesOn } from './heavy-routes';
import { REBUILD_LAST_KEY, STEP_JOB_KEY } from './keys';
import { updbActive } from './reconcile';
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
import type { Payload } from './types';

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
 * Whether the site has no compiled container and a rebuild job should compile it, instead of a
 * request doing it inline. After a failed rebuild this stays false, so a site that cannot page
 * keeps the behaviour it had; `/__rebuild` clears the failure.
 */
export function containerOwed(site: SitePhpDurableObject): boolean {
	if (!rebuildStepped(site.env) || cmsOf(site.env) !== 'drupal') return false;
	const last = lastRebuild(site);
	if (last && last['state'] !== 'done') return false;
	return site.containerMissing();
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
export function claimRebuildKind(site: SitePhpDurableObject): RebuildKind | undefined {
	if (!rebuildStepped(site.env) || cmsOf(site.env) !== 'drupal') return undefined;
	if (claimInstallOwed(site)) return 'claim';
	return containerOwed(site) ? 'container' : undefined;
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
		(heavyRoutesOn(site.env) && elasticTrigger(site.env) !== 'off');
	const job: StepJob = {
		name: REBUILD_JOB,
		plan,
		next: 0,
		startedAt: site.nowMs(),
		...(refusedBefore ? { paged: 0 } : {})
	};
	site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_LAST_KEY);
	site.contOpen = undefined;
	return { ok: true, job };
}

/**
 * The 503 a route that boots a kernel answers while a rebuild job is stored, or right after it
 * starts one because the container is owed, so the compile runs as the job and not inline. Undefined
 * when the route may boot. `owed` is the kind the caller already worked out (a claim's install).
 */
export async function holdForRebuild(
	site: SitePhpDurableObject,
	owed: RebuildKind | undefined = containerOwed(site) ? 'container' : undefined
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
	if (!rebuildOpen(site) && owed !== undefined && updbActive(site))
		return Response.json(
			{ ok: false, error: 'a database update is running; retry when it finishes' },
			{ status: 503, headers: { 'retry-after': '5', 'x-cfw-rebuild': 'waiting' } }
		);
	if (!rebuildOpen(site) && !(owed !== undefined && startRebuild(site, owed).ok))
		return undefined;
	await site.setAlarmAt(site.nowMs() + 1, true);
	return Response.json(
		{ ok: false, error: 'rebuilding', how: 'the container is being compiled; retry shortly' },
		{ status: 503, headers: { 'retry-after': '2', 'x-cfw-rebuild': 'running' } }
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
	const prior = site.suppressBump;
	site.suppressBump = true;
	let stepped: StepOutcome;
	try {
		stepped = await advanceStepJob(site, REBUILD_JOB, async () => job.plan, rebuildFragment);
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
		site.metaSet(REBUILD_LAST_KEY, JSON.stringify({ state: 'done', kind, at }));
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
	await abandonStepJobStaged(site, reason);
	// the drop path ends the run's db handle and releases its growth cap; the setter does neither
	site.dropInterpreter();
	site.php = undefined;
	if (stepped.state === 'refused') {
		site.metaSet(
			REBUILD_LAST_KEY,
			JSON.stringify({ state: 'refused', kind, at, step: stepped.step, ...pagedOutcome })
		);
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
	site.metaSet(
		REBUILD_LAST_KEY,
		JSON.stringify({
			state: 'failed',
			kind,
			at,
			...pagedOutcome,
			error: String(stepped.reply['error'] ?? '')
		})
	);
	return { status: 500, body: { ...stepped.reply, ...progress }, open: false };
}

/** the owner's way out of a job that cannot continue: the job and any checkpoint go, committed rows stay */
export function abandonRebuild(site: SitePhpDurableObject): boolean {
	const held = rebuildJob(site) !== undefined;
	if (held) abandonStepJob(site, 'owner');
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', REBUILD_LAST_KEY);
	return held;
}
