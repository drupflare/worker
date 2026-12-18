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
/** the one method of a site's SQL handle this helper needs */
interface ListSql {
	exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

/**
 * Lists a module in the stored `core.extension` without running an enable, for a test that needs
 * the module to count as enabled when the container decision reads it.
 */
export function listEnabledModule(sql: ListSql, name: string): void {
	const row = sql.exec("SELECT data FROM config WHERE name = 'core.extension'").toArray()[0] as
		{ data: string } | undefined;
	const head = /s:6:"module";a:(\d+):\{/.exec(row?.data ?? '');
	if (row === undefined || head === null) throw new Error('core.extension lists no modules');
	const data = row.data.replace(
		head[0],
		`s:6:"module";a:${Number(head[1]) + 1}:{s:${name.length}:"${name}";i:0;`
	);
	sql.exec("UPDATE config SET data = ? WHERE name = 'core.extension'", data);
}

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
