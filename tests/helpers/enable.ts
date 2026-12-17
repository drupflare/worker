import type { ServeDo } from './serve-do';

type Payload = Record<string, unknown>;

/**
 * Runs an enable to its end and returns the final answer.
 *
 * An enable is a continuation by default: the first answer and each poll answer `done: false` until
 * the job ends, and only the final answer carries the install's own fields. Each answer reports what
 * its invocation wrote, so the charged totals are summed across the chain. `heapBefore` is the first
 * answer's, since that is the heap the install started from.
 *
 * @param path the request path with its query; every poll repeats it, so `keep=1` holds across polls
 */
export async function enableToEnd(site: ServeDo, path: string): Promise<Payload> {
	const answer = (): Promise<Payload> =>
		site
			.fetch(new Request(`https://do.local${path}`))
			.then((r) => r.json() as Promise<Payload>);
	let rowsWritten = 0;
	let routerStatements = 0;
	let heapBefore: unknown;
	let reply = await answer();
	for (let i = 0; i < 200; i++) {
		rowsWritten += Number(reply['rowsWritten'] ?? 0);
		routerStatements += Number(reply['routerStatements'] ?? 0);
		heapBefore ??= reply['heapBefore'];
		if (reply['done'] !== false) break;
		// busy means an alarm holds the lease, so a tight poll would only spend the loop
		if (reply['busy'] === true) await new Promise((resolve) => setTimeout(resolve, 250));
		reply = await answer();
	}
	return { ...reply, rowsWritten, routerStatements, heapBefore };
}
