import type { PrerenderJob, Renderer } from '../../ops/prerender/types';
import type { SitePhpDurableObject } from '../../site-do';
import { keepSpareMemory } from '../isolate';
import { heldRenderer } from './held';
import { cookieOf, headersOf } from './payload';

/** the PHP that answers one render, given the job's path, the visitor's Cookie header and the origin */
export type RenderCode = (path: string, cookie: string, origin: string) => string;

/**
 * A renderer for a CMS that answers one request per interpreter. WordPress and Joomla define their
 * globals once, so each render boots a fresh interpreter, holds its effects, and drops it after, as
 * the fill path does.
 */
export function oneShotRenderer(
	lane: SitePhpDurableObject,
	origin: string,
	code: RenderCode
): Renderer {
	return {
		async render(job: PrerenderJob, headers) {
			// held by name, since the run drops it from the object when it ends
			const instance = await lane.ensurePhp();
			const { binary } = instance;
			try {
				return await heldRenderer({
					binary: () => binary as unknown as Record<string, unknown>,
					serve: async (job, headers) => {
						const reply = (await lane.runJsonMaybeParked(
							code(job.path, cookieOf(headers), origin)
						)) as Record<string, unknown>;
						return {
							status: Number(reply['status'] ?? 0),
							headers: headersOf(reply),
							body: String(reply['html'] ?? '')
						};
					}
				}).render(job, headers);
			} finally {
				const used = lane.heapBytes(binary)?.byteLength ?? 0;
				lane.renderPeakBytes = Math.max(lane.renderPeakBytes ?? 0, used);
				// the next render boots into this memory instead of beside it
				keepSpareMemory(instance);
				lane.resetPhp();
			}
		}
	};
}
