import type {
	PrerenderBudget,
	PrerenderJob,
	PrerenderReply,
	PrerenderResult,
	Renderer,
	SplitJobs
} from './types';

export interface PrerenderOptions {
	renderer: Renderer;
	/** defaults to same-origin anchors, navigation first */
	split?: SplitJobs;
	seeds: PrerenderJob[];
	headers: [string, string][];
	budget: PrerenderBudget;
	/** paths already rendered or acted on in an earlier run */
	known?: Iterable<string>;
}

interface Queued {
	job: PrerenderJob;
	seq: number;
}

/**
 * Renders the jobs in priority order, then splits each clean page into the jobs it links to.
 * Nothing is skipped by URL: a render holds every effect, and one that tried one is an action.
 */
export async function runPrerender(opts: PrerenderOptions): Promise<PrerenderResult> {
	const { renderer, headers, budget } = opts;
	const split = opts.split ?? splitSameOriginAnchors(headers);
	const need = Math.max(1, budget.rendersPerJob);
	const known = new Set(opts.known);
	const queued = new Set<string>();
	const pending: Queued[] = [];
	const result: PrerenderResult = { rendered: [], actions: [], skipped: [] };
	let seq = 0;
	let renders = 0;

	const enqueue = (job: PrerenderJob, page?: { taken: number }): void => {
		if (queued.has(job.path)) return;
		if (known.has(job.path)) {
			result.skipped.push({ path: job.path, why: 'known' });
			return;
		}
		if (job.depth > budget.maxDepth) {
			result.skipped.push({ path: job.path, why: 'depth' });
			return;
		}
		if (page) {
			if (page.taken >= budget.maxPerPage) {
				result.skipped.push({ path: job.path, why: 'budget' });
				return;
			}
			page.taken++;
		}
		queued.add(job.path);
		pending.push({ job, seq: seq++ });
	};

	for (const job of opts.seeds) enqueue(job);

	// ponytail: re-sorts per pop; a heap once the budget reaches thousands of renders
	while (pending.length > 0) {
		pending.sort((a, b) => a.job.priority - b.job.priority || a.seq - b.seq);
		const head = pending.shift();
		if (!head) break;
		const { job } = head;

		if (renders + need > budget.maxRenders) {
			result.skipped.push({ path: job.path, why: 'budget' });
			continue;
		}

		const replies: PrerenderReply[] = [];
		let stop: 'action' | 'status' | undefined;
		for (let n = 0; n < need && !stop; n++) {
			renders++;
			const reply = await renderer.render(job, headers);
			if (reply.refused.length > 0) stop = 'action';
			else if (reply.status < 200 || reply.status > 299) stop = 'status';
			else replies.push(reply);
		}

		if (stop === 'action') {
			result.actions.push(job.path);
		} else if (stop === 'status') {
			result.skipped.push({ path: job.path, why: 'status' });
		} else {
			result.rendered.push({ job, replies });
			const last = replies.at(-1);
			const page = { taken: 0 };
			if (last) for (const child of split(last, job)) enqueue(child, page);
		}
	}

	return result;
}

const LINK_TAGS = /<(\/?)(nav|a)\b([^>]*)>/gi;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const ENTITY = /&(amp|quot|lt|gt|#39|#x27);/g;
const ENTITIES: Record<string, string> = {
	amp: '&',
	quot: '"',
	lt: '<',
	gt: '>',
	'#39': "'",
	'#x27': "'"
};

/** same-origin anchors from a page, navigation first; absolute links need the session's host header */
export function splitSameOriginAnchors(headers: [string, string][]): SplitJobs {
	const host = headers.find(([k]) => k.toLowerCase() === 'host')?.[1].toLowerCase();
	return (reply, from) => {
		const navigation: PrerenderJob[] = [];
		const body: PrerenderJob[] = [];
		for (const { href, nav } of linksOf(reply.body)) {
			const path = pathOf(href, from.path, host);
			if (path === undefined) continue;
			const job: PrerenderJob = {
				path,
				reason: 'link',
				priority: from.priority + (nav ? 1 : 2),
				depth: from.depth + 1
			};
			if (nav) navigation.push(job);
			else body.push(job);
		}
		return [...navigation, ...body];
	};
}

interface Link {
	href: string;
	nav: boolean;
}

// ponytail: a regex over raw markup; an anchor inside a script, or a `>` inside an attribute value, is read wrong
function linksOf(body: string): Link[] {
	const links: Link[] = [];
	let navDepth = 0;
	for (const [, close = '', tag = '', attrs = ''] of body.matchAll(LINK_TAGS)) {
		if (tag.toLowerCase() === 'nav') {
			navDepth = Math.max(0, navDepth + (close ? -1 : 1));
			continue;
		}
		const m = close ? null : HREF.exec(attrs);
		if (!m) continue;
		const raw = m[1] ?? m[2] ?? m[3] ?? '';
		links.push({
			href: raw.replace(ENTITY, (_, e: string) => ENTITIES[e] ?? ''),
			nav: navDepth > 0
		});
	}
	return links;
}

function pathOf(href: string, from: string, host: string | undefined): string | undefined {
	const link = href.trim();
	if (link === '' || link.startsWith('#')) return undefined;
	const base = host ?? 'origin.invalid';
	let url: URL;
	try {
		url = new URL(link, `https://${base}${from}`);
	} catch {
		return undefined;
	}
	if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.host !== base)
		return undefined;
	return url.pathname + url.search;
}
