import { claimIsolate } from '@drupflare/buildsmith/hosts/cloudflare';
import { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { readContainerRows } from './compile-lane';
import { abandonRebuild, advanceRebuild, rebuildJob, startRebuild } from './rebuild';

/** the claim each lane object holds on its isolate, until its compile ends */
const claims = new Map<string, () => void>();

/**
 * A helper lane that compiles one site's container on its own Durable Object class.
 *
 * It is the site class with its own binding and migration, so it never shares an isolate with a
 * site object. It holds an isolate claim for the length of one compile, and the primary drives it
 * with `__compile` polls the way it drives a pool lane's copy. Only `__compile` and the restore
 * routes it inherits are reached from the primary.
 */
export class ContainerLane extends SitePhpDurableObject {
	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === '/__compile') return compileAction(this, request, url);
		return super.fetch(request);
	}
}

async function compileAction(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	if (request.method !== 'POST') {
		return Response.json({ error: 'compile is a POST' }, { status: 405 });
	}
	const name = site.ctx.id.name ?? '';
	const action = url.searchParams.get('action');
	if (action === 'abandon') {
		abandonRebuild(site);
		return settle(name, { state: 'abandoned' });
	}
	if (action !== 'advance') {
		return Response.json(
			{ error: 'compile needs ?action=advance or abandon' },
			{ status: 400 }
		);
	}
	if (!claims.has(name)) {
		const release = claimIsolate(name);
		if (release === undefined) {
			return Response.json(
				{ state: 'busy', error: 'another container lane holds this isolate' },
				{ status: 409 }
			);
		}
		claims.set(name, release);
	}
	try {
		if (rebuildJob(site) === undefined) {
			const started = startRebuild(site, 'container');
			if (!started.ok) return settle(name, { state: 'failed', error: started.error });
		}
		const answer = await advanceRebuild(site);
		if (answer.busy) return Response.json({ state: 'busy' }, { status: 202 });
		if (answer.status === 202) return Response.json({ state: 'more' }, { status: 202 });
		if (answer.status === 200 && answer.body['done'] === true) {
			return settle(name, { state: 'done', rows: readContainerRows(site) });
		}
		return settle(name, {
			state: 'failed',
			error: String(answer.body['error'] ?? `status ${answer.status}`)
		});
	} catch (e) {
		return settle(name, { state: 'failed', error: errorMessage(e) });
	}
}

/** answers, and releases the isolate claim unless the job is still running */
function settle(name: string, body: Record<string, unknown>): Response {
	if (body['state'] !== 'busy' && body['state'] !== 'more') {
		claims.get(name)?.();
		claims.delete(name);
	}
	return Response.json(body);
}
