import { drupalCronEnabled } from '../../ops/cron-drive';
import type { SitePhpDurableObject } from '../../site-do';
import { cmsOf } from '../../util/cms';
import { jsonError } from '../../util/reply';
import { phasesFor } from '../boot/tree';

/**
 * Reads when cron last ran, and on POST asks the next alarm to run one pass without waiting for
 * the interval. The quota ladder and a fill backlog still hold it back. Drupal only.
 */
export async function cron(site: SitePhpDurableObject, request: Request): Promise<Response> {
	const enabled = phasesFor(cmsOf(site.env)).cron === 'drupal' && drupalCronEnabled(site.env);
	const lastRunMs = (await site.storage.get<number>('cronLastRunMs')) ?? null;
	if (request.method === 'POST') {
		if (!enabled) return jsonError('cron cannot be forced on this site', 409);
		await site.storage.put('cronForce', true);
		await site.setAlarmAt(site.nowMs() + 1, true);
	}
	return Response.json({
		ok: true,
		enabled,
		queued: (await site.storage.get<boolean>('cronForce')) === true,
		lastRunMs,
		lastResult: site.lastCron?.value ?? null
	});
}
