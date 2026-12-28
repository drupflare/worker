import { DurableObject } from 'cloudflare:workers';
import { type IdentityChange, identityChange } from '../ops/edge/identity-writes';
import { createKeeper, type Keeper } from '../ops/edge/keeper';
import type { KeptPlan } from '../ops/edge/keeper-types';
import { cookieFingerprint, parseRenewalReply, type RenewalReply } from '../ops/edge/plan';
import { planWitness, sessionCookieValue } from '../ops/meters/auth-budget';
import { drupalSessionRowId } from '../ops/replica/policy';
import { replicaName } from '../ops/replica/routing';
import type { SitePhpDurableObject } from '../site-do';

/** how long an expiry renewal waits on the fence before it renders live, in ms */
export const FENCE_DEADLINE_MS = 25;

/** the bumps the fence keeps, the same window the primary reports in `x-cfw-tag-deltas` */
const DELTA_KEPT = 8;

const STATE_KEY = 'state';

const SWEEP_EVERY_MS = 24 * 3_600_000;

type FenceState = RenewalReply & { deltas: [number, string[] | null][] };

/**
 * One site's identity and recent generation bumps, held apart from the site so a check never
 * waits on a render.
 *
 * It runs no PHP and imports no interpreter, so it answers while the primary is rendering. The
 * primary publishes its whole state after each change; a publish older than what the fence holds
 * is ignored.
 */
export class FenceObject extends DurableObject {
	private held?: Keeper;
	private sweepSet = false;

	/** the plans this object keeps, over its own storage */
	private get keeper(): Keeper {
		this.held ??= createKeeper((query, ...params) =>
			this.ctx.storage.sql
				.exec(query, ...params.map((p) => (p instanceof Uint8Array ? p.slice().buffer : p)))
				.toArray()
		);
		return this.held;
	}

	/** one alarm a day drops what 48 idle hours have ended */
	private async scheduleSweep(): Promise<void> {
		if (this.sweepSet) return;
		this.sweepSet = true;
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
		}
	}

	override async alarm(): Promise<void> {
		this.keeper.sweep(Date.now());
		await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const kv = this.ctx.storage.kv;
		if (url.pathname === '/get' && request.method === 'POST') {
			const { session, path, have } = (await request.json()) as Record<string, unknown>;
			if (typeof session !== 'string' || typeof path !== 'string') {
				return Response.json({ error: 'bad get' }, { status: 400 });
			}
			await this.scheduleSweep();
			const id = typeof have === 'string' ? have : '';
			return Response.json(this.keeper.get(session, path, id, Date.now()));
		}
		if (url.pathname === '/put' && request.method === 'POST') {
			// only the renderer reaches this object; the front worker never forwards a client body
			const kept = (await request.json()) as KeptPlan;
			await this.scheduleSweep();
			return Response.json({ stored: this.keeper.put(kept, Date.now()) });
		}
		if (url.pathname === '/publish' && request.method === 'POST') {
			const body = parsePublish(await request.json().catch(() => undefined));
			if (body === undefined) return Response.json({ error: 'bad publish' }, { status: 400 });
			const held = kv.get<FenceState>(STATE_KEY) ?? {
				identity: 0,
				generation: 0,
				deltas: []
			};
			const next: FenceState = {
				identity: Math.max(held.identity, body.identity),
				generation: Math.max(held.generation, body.generation),
				deltas: body.generation >= held.generation ? body.deltas : held.deltas
			};
			kv.put(STATE_KEY, next);
			const ended = this.keeper.apply(body.generation, body.deltas, Date.now());
			if (ended.length > 0) {
				this.ctx.waitUntil(
					requeueLane(
						this.env as { PRERENDER_LANES?: DurableObjectNamespace },
						this.ctx.id.name,
						ended
					)
				);
			}
			// a list can be lost with an evicted primary, so an identity it does not account for ends all
			const moved = body.identity - held.identity;
			if (moved > 1 || (moved === 1 && body.changes.length === 0)) {
				this.keeper.identity(body.identity);
			}
			for (const change of body.changes) {
				if (change.kind === 'session') this.keeper.end(change.session, Date.now());
				else
					this.keeper.identity(
						body.identity,
						change.kind === 'user' ? change.user : undefined
					);
			}
			return Response.json({ identity: next.identity, generation: next.generation });
		}
		if (url.pathname === '/check' && request.method === 'GET') {
			const held = kv.get<FenceState>(STATE_KEY) ?? {
				identity: 0,
				generation: 0,
				deltas: []
			};
			const from = Number(url.searchParams.get('from'));
			return Response.json({
				identity: held.identity,
				generation: held.generation,
				deltas: held.deltas.filter(([gen]) => gen > from)
			});
		}
		return Response.json({ error: 'not a fence route' }, { status: 404 });
	}
}

/** an identity change as the keeper takes it: one session ends, one user or everyone is re-proved */
type WireChange =
	{ kind: 'all' } | { kind: 'user'; user: string } | { kind: 'session'; session: string };

/** hands the plans a save ended to the site's render lane, which renders them again for sessions it still holds */
async function requeueLane(
	env: { PRERENDER_LANES?: DurableObjectNamespace },
	site: string | undefined,
	pairs: { session: string; path: string }[]
): Promise<void> {
	const ns = env.PRERENDER_LANES;
	if (ns === undefined || site === undefined) return;
	await ns
		.get(ns.idFromName(replicaName(site, 1)))
		.fetch('https://do.local/__prerender-requeue', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ pairs })
		})
		.catch(() => undefined);
}

type Publish = {
	identity: number;
	generation: number;
	deltas: [number, string[] | null][];
	changes: WireChange[];
};

function parseChange(raw: unknown): WireChange | undefined {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const { kind, user, session } = raw as Record<string, unknown>;
	if (kind === 'all') return { kind };
	if (kind === 'user' && typeof user === 'string') return { kind, user };
	if (kind === 'session' && typeof session === 'string') return { kind, session };
	return undefined;
}

function parsePublish(raw: unknown): Publish | undefined {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const { identity, generation, deltas, changes } = raw as Record<string, unknown>;
	const wire = Array.isArray(changes) ? changes.map(parseChange) : [];
	if (wire.some((c) => c === undefined)) return undefined;
	if (!Number.isSafeInteger(identity) || !Number.isSafeInteger(generation)) return undefined;
	if (!Array.isArray(deltas)) return undefined;
	const sound = deltas.every(
		(d) =>
			Array.isArray(d) &&
			d.length === 2 &&
			Number.isSafeInteger(d[0]) &&
			(d[1] === null || (Array.isArray(d[1]) && d[1].every((t) => typeof t === 'string')))
	);
	if (!sound) return undefined;
	return {
		identity: identity as number,
		generation: generation as number,
		deltas: (deltas as [number, string[] | null][]).slice(-DELTA_KEPT),
		changes: wire as WireChange[]
	};
}

/** the fence stub for one site, or undefined when the deployment has no fence binding */
export function fenceStub(
	env: { FENCE?: DurableObjectNamespace },
	site: string
): DurableObjectStub | undefined {
	if (!env.FENCE) return undefined;
	return env.FENCE.get(env.FENCE.idFromName(site));
}

/**
 * The fence's answer to an expiry renewal: the identity it holds, the generation, and the bumps
 * after `from`. Undefined when the fence is unbound, unreachable or answers something unreadable,
 * which the caller takes as a live render.
 */
export async function checkEdgeFence(
	env: { FENCE?: DurableObjectNamespace },
	site: string,
	from: number
): Promise<RenewalReply | undefined> {
	const stub = fenceStub(env, site);
	if (stub === undefined) return undefined;
	const res = await stub.fetch(`https://fence/check?from=${from}`);
	if (!res.ok) return undefined;
	return parseRenewalReply(await res.json());
}

/** the identity this object last committed; read from `cfw_meta` once per incarnation */
export function identityOf(site: SitePhpDurableObject): number {
	site.identityNo ??= Number(site.metaGet('identity') ?? 0);
	return site.identityNo;
}

/** records a SQL statement that a primary's driver executed, when it changes who a user is */
export function noteIdentityWrite(site: SitePhpDurableObject, sql: string, params?: unknown): void {
	const change = identityChange(sql, params);
	if (change !== undefined) site.identityPending.push(change);
}

/**
 * The pending changes as the keeper reads them. A destroyed session is named by its
 * `sessions.sid`, which Drupal stores as `Crypt::hashBase64()` of the cookie's session id; it is
 * matched against this request's own session. A sid that is not this request's has no witness to
 * end, so it ends everything, as every identity change did before the scope existed.
 */
async function wireChanges(
	changes: readonly IdentityChange[],
	cookie: string | null | undefined
): Promise<WireChange[]> {
	const value = sessionCookieValue(cookie);
	const own = value === undefined ? undefined : await drupalSessionRowId(value);
	const out: WireChange[] = [];
	for (const change of changes) {
		if (change.kind === 'user') out.push({ kind: 'user', user: change.uid });
		else if (change.kind === 'session' && cookie && change.sid === own) {
			out.push({ kind: 'session', session: await cookieFingerprint(planWitness(cookie)) });
		} else out.push({ kind: 'all' });
	}
	return out;
}

/**
 * Publishes an identity bump or a generation change to the fence, and resolves once the fence
 * holds it.
 *
 * The request path awaits this before it answers, so a sign-out or a block is visible to the next
 * check. Three attempts, then the change stays pending for the next request. Until a publish lands,
 * the fence can hold an older identity, which is the residual window the renewal check cannot close
 * by itself.
 */
export async function settleFence(
	site: SitePhpDurableObject,
	cookie?: string | null
): Promise<void> {
	if (site.identityPending.length === 0 && !site.fenceDirty) return;
	if (site.identityPending.length > 0) {
		site.identityNo = identityOf(site) + 1;
		site.metaSet('identity', site.identityNo);
	}
	site.fenceDirty = false;
	const stub = fenceStub(site.env, site.ctx.id.name ?? '');
	if (stub === undefined) {
		site.identityPending = [];
		return;
	}
	// kept until a publish lands, so a failed publish sends the same changes on the next request
	const sent = site.identityPending.length;
	const body = JSON.stringify({
		identity: identityOf(site),
		generation: site.generation(),
		deltas: site.tagDeltas,
		changes: await wireChanges(site.identityPending.slice(0, sent), cookie)
	});
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const res = await stub.fetch('https://fence/publish', { method: 'POST', body });
			if (res.ok) {
				site.identityPending.splice(0, sent);
				return;
			}
		} catch {
			// retried below; a publish that never lands is retried by the next request
		}
	}
	site.fenceDirty = true;
}
