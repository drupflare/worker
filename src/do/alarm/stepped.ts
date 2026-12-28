import { updbAlarmDelayMs, updbOptions } from '../../ops/updb';
import type { SitePhpDurableObject } from '../../site-do';
import { containerRebuildHold } from '../container-drop';
import { rebuildQuietMs } from '../levers';
import {
	advanceRebuild,
	containerOwed,
	rebuildOpen,
	rebuildStepped,
	startRebuild
} from '../rebuild';
import { updbActive } from '../reconcile';
import { advanceRenderJob, renderJobAlarmDue } from '../render-job';
import type { AlarmContext, AlarmEnd } from './context';

/** a render job a request cut keeps going with no request; it resumes the checkpoint and starts nothing */
export function renderJobPhase({ site }: AlarmContext): Promise<AlarmEnd> | undefined {
	if (!renderJobAlarmDue(site)) return undefined;
	return renderJobFiring(site);
}

async function renderJobFiring(site: SitePhpDurableObject): Promise<AlarmEnd> {
	const answer = await advanceRenderJob(site);
	const outcome = { renderJob: answer };
	site.lastAlarmOutcome = outcome;
	site.alarmFirings = (site.alarmFirings ?? 0) + 1;
	site.alarmRearms = (site.alarmRearms ?? 0) + 1;
	const delay = answer.state === 'more' ? 1 : answer.state === 'busy' ? 500 : 1_000;
	await site.setAlarmAt(site.nowMs() + delay);
	return { outcome };
}

/**
 * A database update in progress owns the chain (a fill from a half-updated schema would cache
 * output the finished site cannot reproduce); an ordinary alarm pays one indexed read.
 */
export function updbPhase({ site }: AlarmContext): Promise<AlarmEnd> | undefined {
	if (!updbActive(site)) return undefined;
	return updbFiring(site);
}

async function updbFiring(site: SitePhpDurableObject): Promise<AlarmEnd> {
	const outcome = await site.updbStepOnce();
	site.lastAlarmOutcome = outcome;
	site.alarmFirings = (site.alarmFirings ?? 0) + 1;
	site.alarmRearms = (site.alarmRearms ?? 0) + 1;
	await site.setAlarmAt(site.nowMs() + updbAlarmDelayMs(outcome?.updb, updbOptions(site.env)));
	return { outcome };
}

/**
 * A container rebuild owns the chain while it runs (a fill would compile the container inline,
 * which is what the job exists to avoid), and starts when the container is missing. After a drop
 * the alarm waits out the quiet window first, so a burst of drops compiles once.
 */
export function rebuildPhase({ site }: AlarmContext): Promise<AlarmEnd> | undefined {
	if (!rebuildStepped(site.env)) return undefined;
	if (!rebuildOpen(site)) {
		if (!containerOwed(site)) return undefined;
		const hold = containerRebuildHold(site, rebuildQuietMs(site.env));
		if (hold !== undefined) return rebuildDeferred(site, hold);
		if (!startRebuild(site, 'container').ok) return undefined;
	}
	return rebuildFiring(site);
}

/** ends the firing and re-arms it for the end of the quiet window; the rebuild starts then */
async function rebuildDeferred(site: SitePhpDurableObject, until: number): Promise<AlarmEnd> {
	const outcome = { rebuild: { deferred: true, until } };
	site.lastAlarmOutcome = outcome;
	site.alarmFirings = (site.alarmFirings ?? 0) + 1;
	site.alarmRearms = (site.alarmRearms ?? 0) + 1;
	await site.setAlarmAt(until);
	return { outcome };
}

async function rebuildFiring(site: SitePhpDurableObject): Promise<AlarmEnd> {
	const answer = await advanceRebuild(site);
	const outcome = { rebuild: { status: answer.status, ...answer.body } };
	site.lastAlarmOutcome = outcome;
	site.alarmFirings = (site.alarmFirings ?? 0) + 1;
	site.alarmRearms = (site.alarmRearms ?? 0) + 1;
	const delay = answer.busy ? 500 : answer.open ? 1 : 1_000;
	await site.setAlarmAt(site.nowMs() + delay);
	return { outcome };
}

/** a stepped operation (a config import, a queue drain) gets one step per firing */
export function opsJobPhase({ site }: AlarmContext): Promise<AlarmEnd> | undefined {
	if (!site.opsJobActive()) return undefined;
	return opsJobFiring(site);
}

async function opsJobFiring(site: SitePhpDurableObject): Promise<AlarmEnd> {
	const outcome = await site.opsJobBeat();
	site.lastAlarmOutcome = outcome;
	site.alarmFirings = (site.alarmFirings ?? 0) + 1;
	site.alarmRearms = (site.alarmRearms ?? 0) + 1;
	await site.setAlarmAt(site.nowMs() + (site.opsJobActive() ? 1 : 1_000));
	return { outcome };
}
