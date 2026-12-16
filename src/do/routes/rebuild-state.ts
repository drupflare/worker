import type { SitePhpDurableObject } from '../../site-do';
import { rebuildJob } from '../rebuild';

/** the stored rebuild job and nothing else, read from one `cfw_meta` row; a poll costs no PHP and no table scan */
export async function rebuildState(site: SitePhpDurableObject): Promise<Response> {
	return Response.json({ rebuild: { job: rebuildJob(site) ?? null } });
}
