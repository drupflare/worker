import type { SitePhpDurableObject } from '../site-do';
import { autoscalePhase } from './alarm/autoscale';
import type { AlarmContext, GatePhase, WorkPhase } from './alarm/context';
import { cronPhase } from './alarm/cron';
import { drainsPhase } from './alarm/drains';
import { fillPhase } from './alarm/fill';
import { healthPhase } from './alarm/health';
import { imagePhase } from './alarm/image';
import { lanePhase } from './alarm/lane';
import { metersPhase } from './alarm/meters';
import { migratePartialPhase, migratePhase } from './alarm/migrate';
import { mirrorsPhase } from './alarm/mirrors';
import { quarantinePhase } from './alarm/quarantine';
import { rearmPhase } from './alarm/rearm';
import { reconcilePhase } from './alarm/reconcile';
import { restorePhase } from './alarm/restore';
import { restorePartsPhase } from './alarm/restore-parts';
import { opsJobPhase, rebuildPhase, renderJobPhase, updbPhase } from './alarm/stepped';
import { recordInDeployment } from './fleet';
import { enterGrowthExempt, leaveGrowthExempt } from './growth/cap';
import { notePlatformKill } from './heavy-routes';
import { keelTrace } from './keel-trace';
import { fillBatchSize, sleepBudgetMs } from './levers';
import { keepLaneReplicating } from './replica/lane';
import { adoptRetained } from './retention';
import { leaseHeld } from './slice-lease';
import { noteAlarmDemand } from './stats';

/**
 * Phases that can end the firing, in order: restore, lane, migration, database update and stepped
 * jobs own the chain; quarantine and a partial database stop the fill; pool growth,
 * reconciliation and the image precede the fill that would boot.
 */
const GATES: GatePhase[] = [
	restorePhase,
	lanePhase,
	migratePhase,
	updbPhase,
	opsJobPhase,
	rebuildPhase,
	renderJobPhase,
	quarantinePhase,
	migratePartialPhase,
	autoscalePhase,
	reconcilePhase,
	imagePhase
];

/** work that never ends the firing; a waiting visitor outranks it, so it follows the fill */
const WORK: WorkPhase[] = [
	fillPhase,
	healthPhase,
	cronPhase,
	drainsPhase,
	mirrorsPhase,
	restorePartsPhase,
	metersPhase
];

// the 1 s rung the partial and autoscale phases use
const LEASE_SKIP_MS = 1_000;

/** one alarm firing: gate phases, work phases, re-arm; `site.gate` is not reentrant */
export async function alarmBody(
	site: SitePhpDurableObject,
	info?: AlarmInvocationInfo
): Promise<any> {
	// the alarm this firing consumed; whatever the firing sets on its way out replaces it
	site.alarmDueMs = undefined;
	// a base left by the last request reads unknown after any boot
	site.effectBase = undefined;
	// before the budgets are read: an alarm never passes handle(), so KV edits would not reach them
	await site.adoptSettings();
	const ctx: AlarmContext = {
		site,
		info,
		outcomes: [],
		maxPages: fillBatchSize(site.env),
		held: false,
		reconcileHeld: false
	};

	for (const phase of GATES) {
		const pending = phase(ctx);
		if (pending === undefined) continue;
		const end = await pending;
		if (end) {
			// a gate that armed its own alarm replaces the arms parked before it
			if (site.alarmDueMs !== undefined) site.armHeldAtMs = undefined;
			return end.outcome;
		}
	}
	for (const phase of WORK) {
		const pending = phase(ctx);
		if (pending) await pending;
	}
	return rearmPhase(ctx);
}

/**
 * A firing that finds a slice holding the lease only re-arms. Its pre-work and its final block
 * would reset the slice's bridge tallies, seal its half-built replication record, settle its plans
 * and flush a tag set that is still filling.
 */
async function skipLeaseHeld(site: SitePhpDurableObject): Promise<any> {
	keelTrace(site, 'alarm-skipped-lease');
	// depth keeps this arm out of the shape gate and the move count, as a firing's arm is
	site.alarmDepth += 1;
	try {
		await site.setAlarmAt(site.nowMs() + LEASE_SKIP_MS);
	} finally {
		site.alarmDepth -= 1;
	}
	return { skipped: 'slice holds the interpreter' };
}

/**
 * Fill one page, then re-arm at +1 ms (each link is a fresh invocation with a fresh budget).
 *
 * The fill runs inside the gate. The return is `any` because the platform discards it and this
 * one feeds `/__serve-stats`.
 */
export async function alarmEntry(
	site: SitePhpDurableObject,
	info?: AlarmInvocationInfo
): Promise<any> {
	if (site.retired) return { retired: true };
	// these count the firing whether or not it does work, so they precede the lease check
	site.lastAlarmAt = site.nowMs();
	// an alarm is a billed invocation, so slicing work into more alarms spends the meter it dodges
	site.doRequestsSinceFlush = (site.doRequestsSinceFlush ?? 0) + 1;
	site.countActivity('alarms');
	if (leaseHeld(site)) return skipLeaseHeld(site);
	await site.adoptSecrets();
	adoptRetained(site);
	recordInDeployment(site);
	site.sleepBudget = { remainingMs: sleepBudgetMs(site.env, 'alarm') };
	// an alarm writes authoritative state (cron), so seal in `finally`: an unsealed buffer
	// would leak into the next request with the wrong parent
	const linearBefore = site.heapNow();
	site.resetBridgeBytes();
	site.holdArming();
	site.alarmDepth += 1;
	enterGrowthExempt(site);
	try {
		// a retry nothing threw for, on code older than the alarm, is a firing the platform killed
		const deployed = Date.parse(site.env.CF_VERSION_METADATA?.timestamp ?? '');
		if (info?.isRetry && !site.alarmThrew && !(deployed > info.scheduledTime))
			notePlatformKill(site);
		const outcome = await alarmBody(site, info);
		noteAlarmDemand(site, outcome, linearBefore);
		return outcome;
	} catch (e) {
		site.alarmThrew = true;
		site.noteRangeError(e, 'alarm');
		throw e;
	} finally {
		try {
			// cron saves content, so settle the plan flag here too; after the work, not at the head
			// of `route()` (DDL on the fast lane would sit next to an open replay)
			site.settlePendingIfOwed();
			const invalidated = site.flushTagPurge();
			if (invalidated.length > 0) site.lastInvalidatedTags = invalidated;
			const settled = site.settlePlans(invalidated);
			if (settled.cleared)
				site.lastPlanPurge = { purged: settled.purged, tags: invalidated.length };
			await site.sealGeneration();
			await keepLaneReplicating(site);
		} finally {
			site.releaseArming();
			site.alarmDepth = Math.max(0, site.alarmDepth - 1);
			leaveGrowthExempt(site);
		}
	}
}
