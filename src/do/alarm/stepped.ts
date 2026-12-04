import { updbAlarmDelayMs, updbOptions } from '../../ops/updb';
import type { SitePhpDurableObject } from '../../site-do';
import {
	advanceRebuild,
	containerOwed,
	rebuildOpen,
	rebuildStepped,
	startRebuild
} from '../rebuild';
import { updbActive } from '../reconcile';
import type { AlarmContext, AlarmEnd } from './context';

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
 * which is what the job exists to avoid), and starts when the container is missing.
 */
export function rebuildPhase({ site }: AlarmContext): Promise<AlarmEnd> | undefined {
	if (!rebuildStepped(site.env)) return undefined;
	if (!rebuildOpen(site) && !(containerOwed(site) && startRebuild(site, 'container').ok)) {
		return undefined;
	}
	return rebuildFiring(site);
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
