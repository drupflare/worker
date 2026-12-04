import type { SitePhpDurableObject } from '../../site-do';
import { jsonError } from '../../util/reply';
import {
	abandonRebuild,
	advanceRebuild,
	lastRebuild,
	rebuildJob,
	rebuildStepped,
	startRebuild,
	type RebuildKind
} from '../rebuild';
import { leaseHeld } from '../slice-lease';

/**
 * Compiles the container, or flushes every cache and rebuilds it, as a stepped job.
 *
 * `kind=container` (the default) or `kind=flush` starts one when none is stored, and each call
 * advances the job one invocation, answering 202 with `retry-after` until it ends, as `/__enable`
 * does. `status=1` reads the job and how the last one ended without advancing; `abandon=1` removes
 * a job and clears the failure that stops an automatic start. Refused with 409 unless
 * `REBUILD_STEPPED=1`.
 */
export async function rebuild(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	if (!rebuildStepped(site.env)) return jsonError('REBUILD_STEPPED is off', 409);
	if (url.searchParams.get('abandon') === '1') {
		if (leaseHeld(site)) {
			return Response.json(
				{ ok: false, error: 'a slice is running; try again' },
				{ status: 409 }
			);
		}
		return Response.json({ ok: true, abandoned: abandonRebuild(site) });
	}
	if (url.searchParams.get('status') === '1') {
		const job = rebuildJob(site);
		return Response.json({
			ok: true,
			job: job ?? null,
			last: lastRebuild(site) ?? null
		});
	}
	const asked = url.searchParams.get('kind') ?? 'container';
	if (asked !== 'container' && asked !== 'flush') {
		return jsonError('kind is container or flush', 400);
	}
	// a slice owns the interpreter; starting or advancing here would drop it under that slice
	if (leaseHeld(site)) {
		return Response.json(
			{ ok: true, done: false, busy: true, poll: '/__rebuild' },
			{ status: 202, headers: { 'retry-after': '2' } }
		);
	}
	const started = startRebuild(site, asked as RebuildKind);
	if (!started.ok) return jsonError(started.error, 409);
	// a fresh interpreter for a job with no checkpoint: memory only grows, and a resident kernel
	// would skip the boot the step exists to run; drop and boot cannot share an invocation
	if (started.job.cont === undefined && site.php?.binary) {
		const oversized = site.oversized();
		site.php = undefined;
		if (oversized) {
			return Response.json({
				ok: false,
				retry: true,
				droppedInterpreter: true,
				error: 'dropped the interpreter to free its heap; call again'
			});
		}
	}
	const answer = await advanceRebuild(site);
	return Response.json(answer.body, { status: answer.status, headers: answer.headers });
}
