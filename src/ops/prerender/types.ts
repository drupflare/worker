// imports nothing from the worker: no cms, php or platform types, plain data only

/** why a page is rendered ahead of a visit */
export type PrerenderReason = 'install' | 'login' | 'link' | 'save';

/** one page to render ahead; a lower priority runs first */
export interface PrerenderJob {
	path: string;
	reason: PrerenderReason;
	priority: number;
	depth: number;
}

/** what a render tried to do beyond answering */
export interface RefusedEffect {
	kind: 'database' | 'mail' | 'http' | 'file' | 'queue';
	detail: string;
}

export interface PrerenderReply {
	status: number;
	headers: [string, string][];
	body: string;
	refused: RefusedEffect[];
	/** tables whose writes the render discarded (queue, state); a reply with any is sampled only from a path with no query string */
	dropped?: string[];
}

/** the passed interpreter: renders one job with every effect held */
export interface Renderer {
	render(job: PrerenderJob, headers: [string, string][]): Promise<PrerenderReply>;
}

/** the callback that says which further jobs a rendered page splits into */
export type SplitJobs = (reply: PrerenderReply, from: PrerenderJob) => PrerenderJob[];

export interface PrerenderBudget {
	maxRenders: number;
	maxDepth: number;
	maxPerPage: number;
	/** renders of one page before its plan can compile */
	rendersPerJob: number;
}

export interface PrerenderResult {
	/** jobs whose replies held nothing beyond the answer */
	rendered: { job: PrerenderJob; replies: PrerenderReply[] }[];
	/** paths that tried to act; the caller remembers them and passes them back */
	actions: string[];
	skipped: { path: string; why: 'known' | 'budget' | 'depth' | 'status' }[];
}

/** tokens a cms would mint for one session, computed outside it */
export interface SessionTokens {
	token(value: string): Promise<string>;
}
