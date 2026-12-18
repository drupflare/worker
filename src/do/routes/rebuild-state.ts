import type { SitePhpDurableObject } from '../../site-do';
import { STEP_JOB_KEY } from '../keys';
import { rebuildJob, renderHeld } from '../rebuild';
import { stepSlotView } from '../stats';

/**
 * The stored rebuild job, the step slot's occupant and whether a serve would answer 503 now. Reads
 * no PHP. `held` is `renderHeld`, the serve path's own test, so a lane waiting on it waits on what
 * the renders wait on.
 */
export async function rebuildState(site: SitePhpDurableObject): Promise<Response> {
	const slot = stepSlotView(site.metaGet(STEP_JOB_KEY));
	return Response.json({
		rebuild: { job: rebuildJob(site) ?? null },
		stepSlot: slot,
		held: renderHeld(site)
	});
}
