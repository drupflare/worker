import type { SitePhpDurableObject } from '../site-do';
import { elasticConfig, startPaged, type ElasticConfig } from './elastic';
import { primePagedImage } from './paged-image-boot';

/** what a request asked for through its headers: a paged serve, or a fresh native boot as the control */
export type ElasticAsk = { mode: 'native' } | { mode: 'paged'; config: ElasticConfig };

/**
 * `x-elastic-frames` (a count, or `native`), `x-elastic-store` and `x-elastic-cap-mib` on a request
 * to a `PW_DIAGNOSTICS=1` site that carries the paged interpreter. Anything else is not asked.
 */
export function elasticAsk(site: SitePhpDurableObject, request: Request): ElasticAsk | undefined {
	if ((site.env as { PW_DIAGNOSTICS?: string }).PW_DIAGNOSTICS !== '1') return undefined;
	const frames = request.headers.get('x-elastic-frames');
	if (!frames) return undefined;
	if (frames === 'native') return { mode: 'native' };
	if (!site.elasticArm) return undefined;
	const config = elasticConfig({
		ELASTIC_FRAMES: frames,
		ELASTIC_STORE: request.headers.get('x-elastic-store') ?? undefined,
		ELASTIC_CAP_MIB: request.headers.get('x-elastic-cap-mib') ?? undefined,
		ELASTIC_SPILL_ROWS: request.headers.get('x-elastic-spill-rows') ?? undefined
	} as never);
	return config ? { mode: 'paged', config } : undefined;
}

/**
 * Serves one request on a fresh interpreter: the paged one over `ask.config`, or a native boot. The
 * resident interpreter is dropped first and the shipped binary is restored after, so the next
 * request boots native. The reading goes back in `x-elastic-run` and `/heap?op=elasticlast`.
 */
export async function serveElastic(
	site: SitePhpDurableObject,
	ask: ElasticAsk,
	serve: () => Promise<Response>
): Promise<Response> {
	if (ask.mode === 'native') {
		site.dropInterpreter();
		try {
			const res = await serve();
			return withRun(res, {
				mode: 'native-fresh',
				heapNow: site.heapNow(),
				isolateNow: site.isolateNow()
			});
		} finally {
			site.dropInterpreter();
		}
	}
	await primePagedImage(site);
	const session = startPaged(site, ask.config);
	let res: Response;
	let error: string | undefined;
	try {
		await site.ensurePhp({ skipRestore: true, skipReason: 'paged layout' });
		res = await serve();
	} catch (e) {
		error = `${(e as Error)?.name}: ${(e as Error)?.message}`.slice(0, 400);
		throw e;
	} finally {
		session.end({ error });
	}
	return withRun(res, site.lastElastic ?? {});
}

function withRun(res: Response, run: Record<string, unknown>): Response {
	const headers = new Headers(res.headers);
	headers.set('x-elastic-run', JSON.stringify(run));
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const fnv = (s: string): string => {
	let h = 0xcbf29ce484222325n;
	for (let i = 0; i < s.length; i++) {
		h ^= BigInt(s.charCodeAt(i));
		h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return h.toString(16);
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const unhex = (h: string): string => {
	let out = '';
	for (let i = 0; i + 1 < h.length; i += 2)
		out += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
	return out;
};

const DIGEST_ROWS: Record<string, string> = {
	config: "SELECT collection || '/' || name AS k, hex(data) AS v FROM config",
	key_value: "SELECT collection || '/' || name AS k, hex(value) AS v FROM key_value",
	users_field_data:
		"SELECT uid AS k, name || '|' || status || '|' || ifnull(mail,'') AS v FROM users_field_data",
	node_field_data:
		"SELECT nid AS k, vid || '|' || type || '|' || title || '|' || status AS v FROM node_field_data",
	node__body: 'SELECT entity_id AS k, body_value AS v FROM node__body',
	path_alias: "SELECT id AS k, path || '|' || alias AS v FROM path_alias",
	watchdog:
		"SELECT wid AS k, type || '|' || message || '|' || variables || '|' || severity AS v FROM watchdog",
	cfw_page: 'SELECT path AS k, status AS v FROM cfw_page'
};

/**
 * `/heap?op=dbdigest`: every table's row count and a per-row hash of the tables a request can
 * change, with uuids masked because two sites mint their own. Two runs of the same work compare
 * equal on it, which is how a paged run is held to a native one.
 */
export function dbdigest(site: SitePhpDurableObject): Response {
	const sql = site.sql;
	const names = sql
		.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
		)
		.toArray()
		.map((r) => String(r['name']));
	const counts: Record<string, number> = {};
	for (const n of names)
		counts[n] = Number(sql.exec(`SELECT count(*) AS n FROM "${n}"`).toArray()[0]!['n']);
	const rows: Record<string, Record<string, string>> = {};
	for (const [table, query] of Object.entries(DIGEST_ROWS)) {
		if (!(table in counts)) continue;
		const out: Record<string, string> = {};
		for (const r of sql.exec(query).toArray()) {
			let k = String(r['k']);
			let v = String(r['v'] ?? '');
			if (table === 'config' || table === 'key_value') v = unhex(v);
			k = k.replace(UUID, 'UUID');
			v = v.replace(UUID, 'UUID');
			out[k] = fnv(v);
		}
		rows[table] = out;
	}
	return Response.json({ tables: names.length, counts, rows });
}
