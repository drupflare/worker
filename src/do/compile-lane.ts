import type { SiteEnv } from '../env';
import { base64Bytes } from '../ops/packed-container';
import type { ProvisionCursor } from '../ops/replica/restore';
import { replicaName } from '../ops/replica/routing';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { provisionLane } from './replica/pool';
import type { Payload, Row } from './types';

/** copy rows per invocation to the compile lane, the same bound a pool lane copy uses */
const COPY_BUDGET = 4_000;

/** copies a lane may restart after a primary commit tore one, before the primary compiles */
const MAX_RESTARTS = 3;

/** where a container job's compile lane stands; stored on the job so a poll resumes it */
export interface CompileLane {
	lane: number;
	phase: 'copy' | 'run';
	cursor?: ProvisionCursor;
	restarts: number;
}

/** one `cache_container` row as it crosses the lane boundary; `data` is base64 because it carries NULs */
export interface LaneRow {
	cid: string;
	data: string;
	expire: number;
	created: number;
	serialized: number;
	tags: string;
	checksum: string;
}

/** what one poll of a container job's lane answers: still going, finished with rows, or handed back */
export type LaneStep =
	| { state: 'more'; reply: Payload; compile: CompileLane }
	| { state: 'done'; reply: Payload }
	| { state: 'fallback'; why: string };

/** whether the container compile runs on a helper lane; off unless `CONTAINER_LANE=1` and the binding is set */
export function containerLaneOn(env: SiteEnv | undefined): boolean {
	return String(env?.CONTAINER_LANE ?? '') === '1' && env?.CONTAINER_LANES !== undefined;
}

/** one poll of the lane: copy the primary into it a chunk at a time, then ask it to compile */
export async function laneCompileStep(
	site: SitePhpDurableObject,
	state: CompileLane | undefined
): Promise<LaneStep> {
	const ns = site.env?.CONTAINER_LANES;
	const name = site.ctx.id.name;
	if (ns === undefined || name === undefined) {
		return { state: 'fallback', why: 'the container lane binding or the site name is missing' };
	}
	const compile: CompileLane = state ?? { lane: 1, phase: 'copy', restarts: 0 };
	if (compile.phase === 'copy') return copyStep(site, ns, compile);
	const target = ns.get(ns.idFromName(replicaName(name, compile.lane)));
	return runStep(site, target, compile);
}

async function copyStep(
	site: SitePhpDurableObject,
	ns: DurableObjectNamespace,
	compile: CompileLane
): Promise<LaneStep> {
	const out = await provisionLane(site, compile.lane, compile.cursor, COPY_BUDGET, ns);
	if (out.ok && out.done) {
		return {
			state: 'more',
			reply: { lane: compile.lane, phase: 'copy', copied: out.copied },
			compile: { ...compile, phase: 'run', cursor: undefined }
		};
	}
	if (out.ok) {
		return {
			state: 'more',
			reply: { lane: compile.lane, phase: 'copy', copied: out.copied },
			compile: { ...compile, cursor: out.cursor }
		};
	}
	if (out.torn && compile.restarts < MAX_RESTARTS) {
		return {
			state: 'more',
			reply: { lane: compile.lane, phase: 'copy', torn: true },
			compile: { ...compile, cursor: undefined, restarts: compile.restarts + 1 }
		};
	}
	return { state: 'fallback', why: `copy: ${out.reason}` };
}

/** the lane's answer to one advance: 202 while it works, 200 with rows when it is done */
interface LaneAnswer {
	state?: string;
	rows?: LaneRow[];
	error?: string;
}

async function runStep(
	site: SitePhpDurableObject,
	target: DurableObjectStub,
	compile: CompileLane
): Promise<LaneStep> {
	let res: Response;
	try {
		res = await target.fetch(
			new Request('https://do.local/__compile?action=advance', { method: 'POST' })
		);
	} catch (e) {
		return { state: 'fallback', why: `run: ${errorMessage(e)}` };
	}
	if (res.status === 202) {
		return { state: 'more', reply: { lane: compile.lane, phase: 'run' }, compile };
	}
	const body = (await res.json().catch(() => ({}))) as LaneAnswer;
	if (res.status === 200 && body.state === 'done' && (body.rows?.length ?? 0) > 0) {
		writeLaneRows(site, body.rows ?? []);
		return {
			state: 'done',
			reply: { ok: true, rows: body.rows?.length ?? 0, path: 'lane', lane: compile.lane }
		};
	}
	return {
		state: 'fallback',
		why: `run: ${body.error ?? `the lane answered ${res.status}`}`
	};
}

/** stores the lane's rows as this object's container, and drops discovery with them as the compile does */
export function writeLaneRows(site: SitePhpDurableObject, rows: LaneRow[]): void {
	site.sql.exec('DELETE FROM cache_container');
	for (const row of rows) {
		site.sql.exec(
			'INSERT INTO cache_container (cid, data, expire, created, serialized, tags, checksum) VALUES (?, ?, ?, ?, ?, ?, ?)',
			row.cid,
			base64Bytes(row.data),
			row.expire,
			row.created,
			row.serialized,
			row.tags,
			row.checksum
		);
	}
	site.sql.exec('DELETE FROM cache_discovery');
}

/** asks the lane to drop its job and its claim; best effort, a lane that cannot answer keeps nothing the primary reads */
export async function abandonCompileLane(
	site: SitePhpDurableObject,
	compile: CompileLane | undefined
): Promise<void> {
	const ns = site.env?.CONTAINER_LANES;
	const name = site.ctx.id.name;
	if (compile === undefined || ns === undefined || name === undefined) return;
	try {
		await ns
			.get(ns.idFromName(replicaName(name, compile.lane)))
			.fetch(new Request('https://do.local/__compile?action=abandon', { method: 'POST' }));
	} catch {
		// the lane is unreachable; the primary compiles and the lane's claim ends with its isolate
	}
}

/** the container rows an object holds, with the data base64 for the trip back to the primary */
export function readContainerRows(site: SitePhpDurableObject): LaneRow[] {
	const rows = Array.from(
		site.sql.exec<
			Row<{
				cid: string;
				data: ArrayBuffer | Uint8Array;
				expire: number;
				created: number;
				serialized: number;
				tags: string;
				checksum: string;
			}>
		>('SELECT cid, data, expire, created, serialized, tags, checksum FROM cache_container')
	);
	return rows.map((r) => ({
		cid: r.cid,
		data: bytesBase64(r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data)),
		expire: r.expire,
		created: r.created,
		serialized: r.serialized,
		tags: r.tags,
		checksum: r.checksum
	}));
}

/** base64 of a byte array, in chunks so a large row does not overflow the argument list */
export function bytesBase64(bytes: Uint8Array): string {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(text);
}
