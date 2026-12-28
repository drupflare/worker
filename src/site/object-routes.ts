import { holdBudgetMs } from '../do/hold';
import { deploymentReport } from './deployment';
import type { FrontContext } from './types';

/** how often a claim asks the object for the next warm pass while it is incomplete */
const PREPARE_POLL_MS = 250;

/** The site's own health, plus every other site claimed on this deployment. */
export async function healthRoute(f: FrontContext): Promise<Response | undefined> {
	const { request, url, env, site, stubOf } = f;
	// the site's own health, plus every other site claimed on this deployment: a site that is
	// not primary is unreachable from an unmapped host, and this is where its owner sees it
	if (url.pathname === '/health' && request.method === 'GET' && !url.searchParams.has('clear')) {
		const probe = new URL(request.url);
		probe.pathname = '/__health';
		probe.searchParams.set('site', site);
		const res = await stubOf().fetch(new Request(probe, { headers: request.headers }));
		if (!res.ok) return res;
		const body = (await res.json()) as Record<string, unknown>;
		const report = await deploymentReport(env).catch(() => null);
		return Response.json(
			{
				...body,
				deployment: report && {
					...report.deployment,
					serving: site,
					otherSites: report.sites.filter((one) => one.site !== site),
					...(report.degraded === undefined ? {} : { degraded: report.degraded })
				}
			},
			{ status: res.status }
		);
	}
	return undefined;
}

/** Runs the claim's two preparatory object invocations before the claim itself. */
export async function claimPhases(f: FrontContext): Promise<Response | undefined> {
	const { request, url, site, stubOf, env } = f;
	// a claim is three invocations (a reset rolls one back whole): caches, install, claim; the
	// first two answers go unread since the claim repeats their idempotent repairs
	if (
		url.pathname === '/firstrun' &&
		request.method === 'POST' &&
		!url.searchParams.has('force') &&
		!url.searchParams.has('pass')
	) {
		for (const phase of ['warm', 'consistency']) {
			const prepare = new URL(request.url);
			prepare.pathname = '/__firstrun';
			prepare.search = '';
			prepare.searchParams.set('site', site);
			prepare.searchParams.set('phase', phase);
			if (env.CLAIM_WARM_STEPS === '1') {
				// a warm pass that is not complete is repeated until the hold ends, then answered 503
				const until = Date.now() + holdBudgetMs(env);
				for (;;) {
					const response = await stubOf().fetch(
						new Request(prepare, { method: 'POST', body: '{}' })
					);
					if (response.status === 409) {
						await response.body?.cancel();
						return undefined;
					}
					if (!response.ok) return response;
					const progress = (await response.json()) as {
						complete?: boolean;
						completed?: number;
						total?: number;
					};
					if (phase !== 'warm' || progress.complete !== false) break;
					if (Date.now() >= until)
						return Response.json(
							{
								ok: false,
								preparing: true,
								error: 'Site preparation is in progress. Retry shortly.',
								completed: progress.completed,
								total: progress.total
							},
							{
								status: 503,
								headers: { 'retry-after': '2', 'cache-control': 'no-store' }
							}
						);
					await new Promise<void>((resolve) => setTimeout(resolve, PREPARE_POLL_MS));
				}
				continue;
			}
			await stubOf()
				.fetch(new Request(prepare, { method: 'POST', body: '{}' }))
				.then((res) => res.body?.cancel())
				.catch(() => undefined);
		}
	}
	return undefined;
}
