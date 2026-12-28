/**
 * Compiled render plans answered by the front worker, with no Durable Object hop.
 *
 * An authenticated page cannot use `caches.default` or the KV page tier (both are keyed without a
 * user). Every tier outside the isolate costs 5-12 ms (the object hop 12); isolate memory costs 0.
 *
 * Why serving a plan is safe:
 *
 * 1. A plan is compiled from two different sessions of one role set and served only to a session
 *    whose own live render has agreed with it. Anything constant for one user and different for
 *    another varies between the samples, so the compiler names an unknown slot and
 *    {@link unservableSlots} refuses the plan. The per-session agreement in {@link lookupEdgePlan}
 *    is unconditional: the two-session proof cannot see a third user whose shared region differs.
 * 2. The plan must reproduce both renders byte for byte ({@link planExplainsBoth}), hold no slot it
 *    cannot generate and survive {@link generatorAgrees}.
 * 3. A plan is fenced by the cache tags its render carried: a bump whose tags are disjoint from them
    leaves it serving, and any other bump (or one the isolate cannot account for) drops it.
 * 4. The structural refusals mirror `putPage()`: GET, 200, HTML, a real render, and no changed
 *    session cookie.
 * 5. Session-constant tokens (`form_token`, the run-cron and updates links, `theme_token`) are
 *    filled only from the requesting cookie's own render, shown twice unchanged ({@link believedSessionTokens}).
 *
 * Private fallback: a site with one editor never gets two sessions, so two renders of the same
 * session compile a plan under {@link privatePlanKey}, served to that session only. Every other
 * refusal still runs. It is never mirrored to KV and is compiled only while the shared key has no
 * serving plan. Only a private plan may hold a volatile region or a query, nonce or Joomla token
 * slot ({@link ownedOnlySlots}); a shared compile carrying one is refused.
 *
 * Not covered: staleness up to {@link GENERATION_TRUST_MS} for a bump made elsewhere, and a message
 * Drupal queued for the visitor's next page (a plan compiled from renders without it would omit it;
 * {@link forgetWitness} drops that session's agreement on any non-GET).
 *
 * Session lifetime: Drupal can end a session under a cookie the client keeps sending.
 * {@link rememberRoles} records what the object reported per cookie, and {@link PLAN_TTL_MS} stops
 * the plan serving until a live render agrees again (once a minute, not once per request).
 * @module
 */

import { WITNESS_CLOCK } from '../meters/auth-budget';
import { moduleHeaderRecord } from '../module/headers';
import { pageKvEnabled, type PageKv, type PageStoreEnv } from '../page/store';
import {
	compilePlan,
	fillSlots,
	generatorAgrees,
	ownedOnlySlots,
	planExplainsBoth,
	runPlan,
	sessionCsrf,
	sessionTokensOf,
	unservableSlots,
	volatileSamples,
	volatileValuesOf,
	type RenderPlan,
	type SlotValues
} from '../render-plan';

// a minute of staleness is the owner's allowance; a bump this isolate learns is fenced at once
/** how long an isolate serves plans against a generation it learned, in ms */
export const GENERATION_TRUST_MS = 60_000;

/**
 * How long a compiled plan serves before one live render has to agree with it again, in ms.
 *
 * It bounds how long an ended session keeps being answered from a plan, so it is a security
 * parameter. Revalidation costs one render, not the three a compile costs.
 */
export const PLAN_TTL_MS = 60_000;

/**
 * Whether the tier runs at all: on unless an operator sets `0`, on both plans.
 *
 * It is on `KV_OVERRIDABLE` because turning it off only costs the object hop.
 */
export function edgePlanEnabled(env?: { EDGE_PLAN?: string }): boolean {
	const set = env?.EDGE_PLAN;
	if (set !== undefined && String(set) !== '') return String(set) === '1';
	return true;
}

/**
 * Warm renders kept for one key before a compile is attempted.
 *
 * A route's first render is cold: it warms Drupal's asset library cache and its stylesheet list
 * differs from every later render (136 links against 125 on the same route, measured 2026-12-25).
 * A cold render is never kept; see the `cold` argument of {@link noteEdgeRender}.
 */
export const SAMPLES_PER_COMPILE = 2;

/**
 * Compiles the proofs may refuse for one key before it stops trying.
 *
 * One unlucky pair of renders can refuse (an `H:i` timestamp crossing a minute, a queue count, a
 * message varies and is not a slot), so a single refusal must not latch for the generation:
 * `/admin/content` on `wrangler dev` is 12.6-17.9 req/s unserved against 221-400 req/s served.
 *
 * It stays bounded, since a page that varies every render would otherwise spend a diff every third
 * render forever. A spent key tries again after {@link PLAN_TTL_MS}: a re-proof drops a plan whose
 * page ticks (a "Member for" line) and each recompile can refuse, so a permanent latch would
 * eventually stop a page that holds a plan most of the time.
 */
export const PLAN_COMPILE_ATTEMPTS = 3;

/** how many keys one isolate holds (a clear is cheaper than an LRU, as with `genMemo`) */
export const EDGE_PLAN_ENTRIES = 64;

/** ceiling on the bytes those keys hold, against a 128 MB isolate */
export const EDGE_PLAN_BYTES = 8_388_608;

/** seconds a plan lives in KV; it is generation-keyed, so this is a floor on garbage */
export const EDGE_PLAN_KV_TTL_S = 300;

/** which tier answered, reported on `x-cfw-plan` so a measurement can tell them apart */
export type PlanTier =
	'mem' | 'private' | 'kv' | 'miss' | 'sampling' | 'compiled' | 'refused' | `skip:${string}`;

type Entry = {
	plan?: RenderPlan;
	/** renders seen for this key; cleared once a compile has been attempted */
	samples: string[];
	/** which session produced each sample, positionally; see {@link noteEdgeRender} */
	witnesses: string[];
	/** the module-set headers each sample carried, positionally */
	sampleHeaders: Record<string, string>[];
	/** sessions whose live render agreed with the stored plan, each at the identity it rendered at */
	agreed: Map<string, number | undefined>;
	/** the identity the latest proof of the plan was taken at; an agreement at any other one does not serve */
	provenIdentity?: number;
	bytes: number;
	/** compiles the proofs have refused for this key; see {@link PLAN_COMPILE_ATTEMPTS} */
	refusals?: number;
	/** when the last refusal was recorded; a spent key tries again {@link PLAN_TTL_MS} after it */
	refusedAt?: number;
	/** keyed to one session rather than to a role set; see {@link privatePlanKey} */
	owned?: boolean;
	/** whether the cold-isolate tier has already been consulted for this key */
	kvChecked?: boolean;
	/** when the plan stops serving until a live render agrees with it again */
	provenUntil?: number;
	/** the site, the generation the plan is proven current at, and the tags it is fenced by */
	site?: string;
	gen?: number;
	tags?: string[];
	/** the generation, tags and identity the held samples rendered under; a change restarts sampling */
	sampleKey?: string;
	/** whether this sampling window has seen its first render; see {@link noteEdgeRender} */
	primed?: boolean;
};

/** the cache tags a plan is fenced by: what its render carried, and the generation it was rendered at */
export type PlanFence = { site: string; gen: number; tags?: string[]; identity?: number };

const store = new Map<string, Entry>();
let heldBytes = 0;

/** what this isolate last learned about a site's generation, and when */
const genSeen = new Map<string, { gen: number; at: number }>();

/** per site, the tags each recent bump named; null when it named none (a site-wide flush) */
const tagDeltas = new Map<string, Map<number, string[] | null>>();

/** how many generations of tag deltas an isolate keeps per site */
const DELTA_GENERATIONS = 32;

/** the role set this isolate last saw a Durable Object report for a session, and when */
const roleSeen = new Map<string, { roles: string; at: number }>();

/** the CSRF token this isolate last saw in a render for a session, and when */
const csrfSeen = new Map<string, { token: string; at: number }>();

/** one session-constant token as that session was shown it; see {@link rememberSessionTokens} */
type SessionToken = { value: string; confirmed: boolean; churned: boolean };

/** the session-constant tokens each session was last shown, by context, and when */
const sessionSeen = new Map<string, { at: number; tokens: Map<string, SessionToken> }>();

/** drops everything this isolate holds; tests use it, and so does an explicit refresh */
export function resetEdgePlans(): void {
	store.clear();
	genSeen.clear();
	tagDeltas.clear();
	roleSeen.clear();
	csrfSeen.clear();
	sessionSeen.clear();
	fenceDrops.clear();
	heldBytes = 0;
}

/** how many keys, bytes and compiled plans this isolate holds */
export function edgePlanStats(): { entries: number; bytes: number; plans: number } {
	let plans = 0;
	for (const e of store.values()) if (e.plan) plans++;
	return { entries: store.size, bytes: heldBytes, plans };
}

/**
 * The isolate-local key: site, role set and path. The generation is not in it, so a plan survives
 * a bump it is fenced against (see {@link lookupEdgePlan}).
 *
 * It is the role set, not the cookie: a cookie key held one plan per session per path (200 users
 * over 50 paths is 10,000 keys against about 150) and every first use was a cold KV read (46-140 ms
 * against 4-5 warm). The narrower key is safe because of {@link noteEdgeRender}: two different
 * sessions must produce the plan and each session must agree with it before being served.
 */
export function edgePlanKey(site: string, roles: string, path: string): string {
	return `${site} ${roles} ${path}`;
}

/**
 * Records what each generation bumped, as the object reported it on a response.
 *
 * A null entry names no tags, so it drops every plan a fence checks. Missing generations are not
 * recorded: a fence that needs one fails, which is the generation rule.
 */
export function rememberTagDeltas(
	site: string,
	deltas: readonly [number, string[] | null][]
): void {
	if (deltas.length === 0) return;
	let held = tagDeltas.get(site);
	if (!held) {
		if (tagDeltas.size > 64) tagDeltas.clear();
		held = new Map();
		tagDeltas.set(site, held);
	}
	for (const [gen, tags] of deltas) held.set(gen, tags);
	if (held.size > DELTA_GENERATIONS) {
		const oldest = [...held.keys()]
			.sort((a, b) => a - b)
			.slice(0, held.size - DELTA_GENERATIONS);
		for (const gen of oldest) held.delete(gen);
	}
}

/**
 * The `x-cfw-tag-deltas` header as {@link rememberTagDeltas} takes it, or none when it is absent or
 * malformed (a malformed header is a missing delta, so the fence falls back).
 */
export function parseTagDeltas(header: string | null): [number, string[] | null][] {
	if (header === null || header === '') return [];
	try {
		const parsed: unknown = JSON.parse(header);
		if (!Array.isArray(parsed)) return [];
		const out: [number, string[] | null][] = [];
		for (const entry of parsed) {
			if (!Array.isArray(entry) || entry.length !== 2) return [];
			const [gen, tags] = entry as [unknown, unknown];
			if (!Number.isSafeInteger(gen)) return [];
			if (
				tags !== null &&
				!(Array.isArray(tags) && tags.every((t) => typeof t === 'string'))
			) {
				return [];
			}
			out.push([gen as number, tags as string[] | null]);
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * The cache tags a rendered page carried, from the `x-cfw-page-tags` header, or undefined when the
 * response did not carry them. Undefined is not an empty fence: a plan without tags serves only at
 * the generation it was rendered at.
 */
export function pageTagsOf(header: string | null): string[] | undefined {
	if (header === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(header);
		if (!Array.isArray(parsed) || !parsed.every((t) => typeof t === 'string')) return undefined;
		return parsed as string[];
	} catch {
		return undefined;
	}
}

/** what a fence found between two generations; see {@link fenceCause} */
export type FenceCause = 'holds' | 'tag' | 'flush' | 'unknown';

/**
 * Why a plan fenced by `tags` does or does not survive the bumps after `from` up to `to`.
 *
 * `tag` names a bump that touched one of the tags and `flush` a site-wide one; both are changes the
 * page itself was rendered under. `unknown` is a generation this isolate holds no delta for, which is
 * the generation rule rather than a change, so it is not counted as a fence drop.
 */
export function fenceCause(
	site: string,
	from: number,
	to: number,
	tags: readonly string[]
): FenceCause {
	const held = tagDeltas.get(site);
	if (to === from) return 'holds';
	if (!held || to - from > DELTA_GENERATIONS) return 'unknown';
	for (let gen = from + 1; gen <= to; gen++) {
		const bumped = held.get(gen);
		if (bumped === undefined) return 'unknown';
		if (bumped === null) return 'flush';
		if (bumped.some((t) => tags.includes(t))) return 'tag';
	}
	return 'holds';
}

/** whether {@link fenceCause} finds the plan's tags untouched between two generations */
export function fenceHolds(
	site: string,
	from: number,
	to: number,
	tags: readonly string[]
): boolean {
	return fenceCause(site, from, to, tags) === 'holds';
}

/** the fence verdict for a held entry at a generation; an entry without a fence never holds */
function entryFenceCause(entry: Entry, to: number): FenceCause {
	if (entry.site === undefined || entry.tags === undefined || entry.gen === undefined) {
		return 'unknown';
	}
	if (to < entry.gen) return 'unknown';
	return fenceCause(entry.site, entry.gen, to, entry.tags);
}

/** plans a tag fence dropped since this isolate started, per request path; see {@link edgePlanFenceDrops} */
const fenceDrops = new Map<string, number>();

/** how many paths the fence-drop counter names before it clears (a clear is cheaper than an LRU) */
const FENCE_DROP_PATHS = 256;

/** counts a `tag` or `flush` drop against the request path in a key, which may carry a private suffix */
function countFenceDrop(key: string): void {
	const shared = key.indexOf(' @') === -1 ? key : key.slice(0, key.indexOf(' @'));
	const path = shared.slice(shared.lastIndexOf(' ') + 1);
	if (fenceDrops.size >= FENCE_DROP_PATHS && !fenceDrops.has(path)) fenceDrops.clear();
	fenceDrops.set(path, (fenceDrops.get(path) ?? 0) + 1);
}

/**
 * The fence drops this isolate has counted, keyed by request path.
 *
 * Only tag-change and site-wide-flush drops count. A generation with no recorded delta is the
 * generation rule, not a change, and is left out.
 */
export function edgePlanFenceDrops(): Record<string, number> {
	return Object.fromEntries(fenceDrops);
}

/** drops a plan a fence refused, counting it when a tag change or flush caused the refusal */
function fenceDropped(key: string, entry: Entry, cause: FenceCause): void {
	if (cause === 'tag' || cause === 'flush') countFenceDrop(key);
	dropPlan(entry);
}

/** drops a held plan, and lets the key consult KV again for the generation that replaces it */
function dropPlan(entry: Entry): void {
	heldBytes -= entry.bytes;
	entry.plan = undefined;
	entry.bytes = 0;
	entry.provenUntil = 0;
	entry.agreed.clear();
	entry.provenIdentity = undefined;
	entry.kvChecked = false;
}

/** whether a session agreed with the plan at the identity the plan is proven at */
function agreedNow(entry: Entry, witness: string): boolean {
	return entry.agreed.has(witness) && entry.agreed.get(witness) === entry.provenIdentity;
}

/**
 * Records a render's agreement with the plan at the render's identity, and moves the plan to it.
 *
 * A newer identity ends every agreement recorded at an older one. A render at an older identity, or one
 * with no identity while the plan has one, proves nothing and changes nothing.
 *
 * @returns whether the render proved the plan
 */
function proveAt(entry: Entry, witness: string, identity: number | undefined): boolean {
	if (identity !== entry.provenIdentity) {
		if (identity === undefined) return false;
		if (entry.provenIdentity !== undefined && identity < entry.provenIdentity) return false;
		entry.provenIdentity = identity;
		entry.agreed.clear();
	}
	if (witness !== '') entry.agreed.set(witness, identity);
	return true;
}

/**
 * The same key narrowed to one session, for the private fallback.
 *
 * Isolate-local only, never a KV key (`roleSeen` already holds raw cookies here, and
 * {@link writeEdgePlan} takes only a shared key).
 */
export function privatePlanKey(key: string, witness: string): string {
	return `${key} @${witness}`;
}

/** how long this isolate trusts a role set it learned from a Durable Object response */
export const ROLE_TRUST_MS = 60_000;

/**
 * The role set as one key component.
 *
 * The object sorts the roles before they leave, so this only joins. Empty means unknown: do not key
 * a plan yet.
 */
export function roleFingerprint(roles: readonly string[] | null | undefined): string {
	if (!Array.isArray(roles) || roles.length === 0) return '';
	return roles.join(',');
}

/**
 * Records the role set a Durable Object reported for a session.
 *
 * It is read off the object's own response, never the request, so it needs no signature (a client
 * presents a cookie, not a role set). A role change, logout or password change moves what the
 * object reports for that cookie, and the key moves with it.
 */
export function rememberRoles(cookie: string, roles: string, nowMs: number): void {
	if (roles === '') return;
	if (roleSeen.size > 256) roleSeen.clear();
	roleSeen.set(cookie, { roles, at: nowMs });
}

/** the role set this isolate may key on for a session, or undefined when it has not learned one */
export function believedRoles(cookie: string, nowMs: number): string | undefined {
	const seen = roleSeen.get(cookie);
	if (!seen) return undefined;
	return nowMs - seen.at < ROLE_TRUST_MS ? seen.roles : undefined;
}

/**
 * Records the session CSRF token a render carried, so a shared plan can substitute it.
 *
 * The token is the one slot value the front worker cannot generate. Like the role set it is learned
 * from the object's own render for this cookie, never the request. Someone else's token would be
 * inert (Drupal refuses it) but break the logout link, so the value is per session.
 */
export function rememberCsrf(cookie: string, token: string | undefined, nowMs: number): void {
	if (token === undefined || cookie === '') return;
	if (csrfSeen.size > 256) csrfSeen.clear();
	csrfSeen.set(cookie, { token, at: nowMs });
}

/** the token this isolate may fill a slot with for a session, or undefined if none is known */
export function believedCsrf(cookie: string, nowMs: number): string | undefined {
	const seen = csrfSeen.get(cookie);
	if (!seen) return undefined;
	return nowMs - seen.at < ROLE_TRUST_MS ? seen.token : undefined;
}

/**
 * Records the session-constant tokens one of a session's own renders carried, by context.
 *
 * A token is believed only once a second render of the same session shows the same value. A value
 * that differs between two renders of one session is never believed while the entry lasts: a plan
 * filled with it would be wrong for the next page that session loads.
 */
export function rememberSessionTokens(
	cookie: string,
	found: Record<string, string>,
	nowMs: number
): void {
	if (cookie === '') return;
	if (sessionSeen.size > 256) sessionSeen.clear();
	const held = sessionSeen.get(cookie);
	const live =
		held && nowMs - held.at < ROLE_TRUST_MS
			? held
			: { at: nowMs, tokens: new Map<string, SessionToken>() };
	for (const [ctx, value] of Object.entries(found)) {
		const prior = live.tokens.get(ctx);
		if (prior === undefined) live.tokens.set(ctx, { value, confirmed: false, churned: false });
		else if (prior.value !== value)
			live.tokens.set(ctx, { value, confirmed: false, churned: true });
		else if (!prior.churned) prior.confirmed = true;
	}
	live.at = nowMs;
	sessionSeen.set(cookie, live);
}

/**
 * The session-constant tokens this session has shown twice and not changed, by context.
 *
 * A context absent here makes any plan that needs it refuse, so a visitor whose own renders have not
 * yet shown every token gets the object's page instead of a value from someone else.
 */
export function believedSessionTokens(cookie: string, nowMs: number): Record<string, string> {
	const out: Record<string, string> = {};
	const held = sessionSeen.get(cookie);
	if (!held || nowMs - held.at >= ROLE_TRUST_MS) return out;
	for (const [ctx, token] of held.tokens) if (token.confirmed) out[ctx] = token.value;
	return out;
}

/**
 * 128 bits of SHA-256 over a key component, so a session token never reaches a listable namespace.
 *
 * It is applied to the role set, which is not a credential; the shared tier is keyed like the
 * isolate-local one so the two cannot disagree about what a plan is for.
 */
export async function cookieFingerprint(cookie: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cookie));
	let out = '';
	for (const b of new Uint8Array(digest).slice(0, 16)) out += b.toString(16).padStart(2, '0');
	return out;
}

/** the shared-tier KV key for a plan, keyed on the hashed role set */
export function edgePlanKvKey(
	site: string,
	generation: number,
	fingerprint: string,
	path: string
): string {
	return `plan:${site}:${generation}:${fingerprint}:${path}`;
}

/** records a generation this isolate learned from a Durable Object response */
export function rememberEdgeGeneration(site: string, generation: number, nowMs: number): void {
	if (genSeen.size > 64) genSeen.clear();
	genSeen.set(site, { gen: generation, at: nowMs });
}

/**
 * The generation this isolate may serve against, or undefined when it does not know one.
 *
 * Undefined past {@link GENERATION_TRUST_MS}, which bounds staleness: the request falls through to
 * the object, whose response teaches this isolate the current generation again.
 */
export function believedGeneration(site: string, nowMs: number): number | undefined {
	const seen = genSeen.get(site);
	if (!seen || nowMs - seen.at >= GENERATION_TRUST_MS) return undefined;
	return seen.gen;
}

function evict(): void {
	while (store.size > EDGE_PLAN_ENTRIES || heldBytes > EDGE_PLAN_BYTES) {
		// private entries go first (one session each; insertion order alone would let a burst of
		// them evict the shared plans carrying the traffic)
		let victim: string | undefined;
		for (const [k, e] of store) {
			if (e.owned) {
				victim = k;
				break;
			}
		}
		if (victim === undefined) {
			const oldest = store.keys().next();
			if (oldest.done) break;
			victim = oldest.value;
		}
		heldBytes -= store.get(victim)?.bytes ?? 0;
		store.delete(victim);
	}
}

function entryFor(key: string, owned = false): Entry {
	let entry = store.get(key);
	if (!entry) {
		entry = {
			samples: [],
			witnesses: [],
			sampleHeaders: [],
			agreed: new Map(),
			bytes: 0,
			owned
		};
		store.set(key, entry);
		evict();
	}
	return entry;
}

/**
 * The plan for this key, or undefined when it has none or has not been proved recently enough.
 *
 * An expired entry keeps its plan: {@link noteEdgeRender} re-proves it against the next live render
 * for one render rather than the three a fresh compile costs.
 */
export function lookupEdgePlan(
	key: string,
	nowMs: number = Date.now(),
	witness?: string,
	generation?: number
): RenderPlan | undefined {
	const entry = store.get(key);
	if (!entry?.plan) return undefined;
	if (nowMs >= (entry.provenUntil ?? 0)) return undefined;
	// a bump the plan's tags are disjoint from keeps it serving; the generation moves to the bump
	// it was checked through, so the next check starts there
	if (generation !== undefined && entry.gen !== generation) {
		const cause = entryFenceCause(entry, generation);
		if (cause !== 'holds') {
			fenceDropped(key, entry, cause);
			return undefined;
		}
		entry.gen = generation;
	}
	// per-session proof, unconditional: the two-session agreement cannot see a third user whose
	// shared region differs (an unread count, a per-user block that is not a placeholder)
	if (witness !== undefined && !agreedNow(entry, witness)) return undefined;
	return entry.plan;
}

/** whether a plan is serving under this key at all, whoever it is for */
export function hasEdgePlan(key: string, nowMs: number = Date.now()): boolean {
	const entry = store.get(key);
	return entry?.plan !== undefined && nowMs < (entry.provenUntil ?? 0);
}

/**
 * Whether this key has spent its compile attempts and waits {@link PLAN_TTL_MS} before retrying.
 *
 * Reported so a latched refusal differs from sampling on `x-cfw-plan` (an 18x throughput gap).
 */
export function edgePlanRefused(key: string, nowMs: number = Date.now()): boolean {
	const entry = store.get(key);
	return (
		(entry?.refusals ?? 0) >= PLAN_COMPILE_ATTEMPTS &&
		nowMs - (entry?.refusedAt ?? 0) < PLAN_TTL_MS
	);
}

/**
 * Drops what a session has proven, and every plan compiled for it alone.
 *
 * Called on a non-GET (the only thing that queues a Drupal message for the next page): the session
 * owes a live render before any plan answers it again, and that render carries the message. A
 * shared plan survives for everybody else.
 */
export function forgetWitness(cookie: string): void {
	if (cookie === '') return;
	sessionSeen.delete(cookie);
	for (const [key, entry] of store) {
		if (entry.owned && key.endsWith(` @${cookie}`)) {
			heldBytes -= entry.bytes;
			store.delete(key);
			continue;
		}
		entry.agreed.delete(cookie);
	}
}

/** drops a session's proofs when its response rotates the cookie, since the session they describe has ended */
export function forgetIfRotated(cookie: string, setCookie: readonly string[]): void {
	if (rotatesSession(cookie, setCookie)) forgetWitness(cookie);
}

/**
 * The object's answer to a plan's expiry check. Only these fields are taken from it.
 *
 * `session` is `valid` for a session the site still accepts, `ended` for one it has closed and
 * `blocked` for an account that may not browse. A reply that does not parse means the check could not
 * be made, and the caller renders live as it does today.
 */
export type RenewalReply = {
	identity: number;
	generation: number;
	deltas: [number, string[] | null][];
};

/**
 * Reads a renewal reply field by field, so a secret the object sent alongside is never copied here.
 *
 * A reply without a recognised session, a role string and a safe-integer generation is undefined.
 */
export function parseRenewalReply(raw: unknown): RenewalReply | undefined {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const { identity, generation, deltas } = raw as Record<string, unknown>;
	if (!Number.isSafeInteger(identity) || !Number.isSafeInteger(generation)) return undefined;
	return {
		identity: identity as number,
		generation: generation as number,
		deltas: parseTagDeltas(JSON.stringify(deltas ?? []))
	};
}

/** the `x-cfw-identity` header as a number, or undefined when the object did not send one */
export function identityHeader(header: string | null): number | undefined {
	if (header === null || !/^\d+$/.test(header)) return undefined;
	const n = Number(header);
	return Number.isSafeInteger(n) ? n : undefined;
}

/** whether the cold-isolate tier is worth consulting for this key; true at most once per key */
export function shouldCheckKv(key: string): boolean {
	const entry = entryFor(key);
	if (entry.kvChecked || entry.plan || edgePlanRefused(key)) return false;
	entry.kvChecked = true;
	return true;
}

/** installs a plan that arrived from KV or was compiled here */
export function storeEdgePlan(
	key: string,
	plan: RenderPlan,
	nowMs: number = Date.now(),
	owned = false,
	fence?: PlanFence
): void {
	const entry = entryFor(key, owned);
	heldBytes -= entry.bytes;
	entry.plan = plan;
	entry.samples = [];
	entry.witnesses = [];
	entry.sampleHeaders = [];
	entry.agreed.clear();
	entry.provenIdentity = fence?.identity;
	entry.site = fence?.site;
	entry.gen = fence?.gen;
	entry.tags = fence?.tags;
	entry.bytes = planBytes(plan);
	entry.provenUntil = nowMs + PLAN_TTL_MS;
	heldBytes += entry.bytes;
	evict();
}

function planBytes(plan: RenderPlan): number {
	let n = 0;
	for (const op of plan.ops) if (op[0] === 't') n += op[1].length;
	return n;
}

/**
 * Whether a live render still agrees with a plan.
 *
 * It re-diffs as {@link generatorAgrees} does: the plan's output for fresh slot values is compiled
 * against Drupal's render and may differ only where the plan has slots. A changed page, or an ended
 * session now rendering as somebody else, moves a constant.
 */
/** whether two header records hold the same names and values */
function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
	const names = Object.keys(a);
	return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

function stillAgrees(plan: RenderPlan, html: string): boolean {
	// the token is from the render being checked (the session's own)
	const values = fillSlots(plan, {
		csrf: sessionCsrf(html),
		session: sessionTokensOf(html),
		volatile: volatileSamples(plan)
	});
	if (values === undefined) return false;
	const generated = runPlan(plan, values);
	if (generated === html) return true;
	const again = compilePlan(generated, html, plan.path);
	return (
		unservableSlots(again).length === 0 &&
		Object.keys(again.slots).length === Object.keys(plan.slots).length
	);
}

/**
 * Records one render, and compiles or re-proves against it.
 *
 * The proofs run here, not at serve time, so a stored plan has already reproduced both renders. A
 * refusal is remembered (a moved generation gives another go) so a hopeless compile does not spend
 * CPU on every render.
 *
 * A plan past {@link PLAN_TTL_MS} is re-proved against this render (one render, not three); one
 * that stops agreeing is dropped and sampling restarts.
 *
 * `owned` marks a key that names one session ({@link privatePlanKey}); it drops only the
 * two-witness requirement, which has no work to do when nobody else is served from the key.
 *
 * `headers` are the module-set headers the render carried. They are part of what a plan holds, so
 * two witnesses must agree on them like on the markup, and a live render whose headers differ from
 * the plan's drops it (a plan stored before headers existed re-proves into one that has them).
 *
 * `fence` is the generation and tags this render ran under. Samples taken under another fence are
 * discarded, so a compile never mixes renders the fence cannot tell apart. Without one the plan
 * is checked against no generation, so only a lookup that passes none will serve it.
 *
 * `cold` marks the render that warmed its route. It is dropped unseen, so a compile is only ever
 * made of warm renders. Without it the first render of a sampling window is dropped, which is the
 * conservative rule: a cold render taken for a warm one would only be refused by the proof.
 *
 * @returns the plan when this render completed a compile, so the caller can mirror it to KV;
 *   undefined for a re-proof (KV already holds it) and for a private plan (never mirrored)
 */
export function noteEdgeRender(
	key: string,
	path: string,
	html: string,
	nowMs: number = Date.now(),
	witness = '',
	owned = false,
	headers: Record<string, string> = {},
	fence?: PlanFence,
	cold?: boolean
): RenderPlan | undefined {
	const entry = entryFor(key, owned);
	if (entry.plan) {
		// an agreed session costs nothing inside the proof window (one re-diff a minute); one that
		// has not agreed is worth a diff, since `lookupEdgePlan()` will not serve it until it does
		const owed = witness !== '' && !agreedNow(entry, witness);
		if (!owed && nowMs < (entry.provenUntil ?? 0)) return undefined;
		if (stillAgrees(entry.plan, html) && sameHeaders(entry.plan.headers ?? {}, headers)) {
			// the session's own render now agrees, which `lookupEdgePlan()` requires
			const expired = nowMs >= (entry.provenUntil ?? 0);
			// with no identity nothing shows the other sessions are still valid, so each proves again
			if (expired && fence?.identity === undefined && entry.provenIdentity === undefined) {
				entry.agreed.clear();
			}
			const proved = proveAt(entry, witness, fence?.identity);
			if (proved && expired) entry.provenUntil = nowMs + PLAN_TTL_MS;
			// the volatile regions serve this render's text from here, not the compile's
			if (proved) Object.assign(entry.plan.sampleB, volatileValuesOf(entry.plan, html));
			return undefined;
		}
		// a disagreement drops the plan for everyone (the shared region is not shared)
		heldBytes -= entry.bytes;
		entry.plan = undefined;
		entry.bytes = 0;
		entry.provenUntil = 0;
		entry.agreed.clear();
		entry.provenIdentity = undefined;
	}
	if ((entry.refusals ?? 0) >= PLAN_COMPILE_ATTEMPTS) {
		if (nowMs - (entry.refusedAt ?? 0) < PLAN_TTL_MS) return undefined;
		entry.refusals = 0;
	}
	// identity is part of the key: samples from two identities must not compile together
	const sampleKey = JSON.stringify([
		fence?.gen ?? null,
		fence?.tags ?? null,
		fence?.identity ?? null
	]);
	if (entry.sampleKey !== sampleKey) {
		entry.samples = [];
		entry.witnesses = [];
		entry.sampleHeaders = [];
		entry.sampleKey = sampleKey;
		entry.primed = false;
	}
	const first = entry.primed !== true;
	entry.primed = true;
	if (cold ?? first) return undefined;
	entry.samples.push(html);
	entry.witnesses.push(witness);
	entry.sampleHeaders.push(headers);
	const n = entry.samples.length;
	if (n < SAMPLES_PER_COMPILE) return undefined;

	const a = entry.samples[n - 2] as string;
	const b = entry.samples[n - 1] as string;
	const wa = entry.witnesses[n - 2] ?? '';
	const wb = entry.witnesses[n - 1] ?? '';
	const ha = entry.sampleHeaders[n - 2] ?? {};
	const hb = entry.sampleHeaders[n - 1] ?? {};
	entry.samples = [];
	entry.witnesses = [];
	entry.sampleHeaders = [];
	entry.primed = false;
	// two different sessions are required (one session's per-user region, such as the toolbar
	// name, would be a constant served to the whole role set); keep the samples and wait
	if (wa === '' || wb === '' || (wa === wb && !owned)) {
		entry.samples = [a, b];
		entry.witnesses = [wa, wb];
		entry.sampleHeaders = [ha, hb];
		entry.primed = true;
		return undefined;
	}
	const plan = compilePlan(a, b, path);
	if (Object.keys(ha).length > 0) plan.headers = ha;
	if (
		!sameHeaders(ha, hb) ||
		unservableSlots(plan).length > 0 ||
		(!owned && ownedOnlySlots(plan).length > 0) ||
		!planExplainsBoth(plan, a, b) ||
		!generatorAgrees(plan)
	) {
		entry.refusals = (entry.refusals ?? 0) + 1;
		entry.refusedAt = nowMs;
		return undefined;
	}
	storeEdgePlan(key, plan, nowMs, owned, fence);
	// both sessions produced it, and so agreed with it, at the identity the samples share
	entry.agreed.set(wa, fence?.identity);
	entry.agreed.set(wb, fence?.identity);
	// a private plan is never mirrored
	return owned ? undefined : plan;
}

/** this request's page, or undefined when the plan holds a slot it cannot fill */
export function runEdgePlan(plan: RenderPlan, supplied: SlotValues = {}): string | undefined {
	const values = fillSlots(plan, supplied);
	if (values === undefined) return undefined;
	return runPlan(plan, values);
}

/** `name=value` pairs from a `Cookie` header, ignoring anything malformed */
function readCookieJar(header: string): Map<string, string> {
	const jar = new Map<string, string>();
	for (const part of header.split(';')) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
	}
	return jar;
}

/**
 * Whether a response changes any cookie the request arrived with.
 *
 * Mere presence of `Set-Cookie` is the wrong test: PHP re-emits the session cookie on every
 * `session_start()` while `session.cookie_lifetime` is non-zero (Drupal ships 2000000), so every
 * authenticated response carries one equal to the request's. A re-send cannot change whose key this
 * is; a new value or a deletion (login, logout, session regeneration) can, and refuses.
 */
export function rotatesSession(cookie: string, setCookie: readonly string[]): boolean {
	if (setCookie.length === 0) return false;
	const jar = readCookieJar(cookie);
	for (const line of setCookie) {
		const pair = line.split(';', 1)[0] ?? '';
		const eq = pair.indexOf('=');
		if (eq <= 0) return true;
		const name = pair.slice(0, eq).trim();
		// WordPress resends its settings clock, and expires an empty setting nobody holds
		if (WITNESS_CLOCK.test(name) || (!jar.has(name) && /;\s*max-age=0\b/i.test(line))) continue;
		if (jar.get(name) !== pair.slice(eq + 1).trim()) return true;
	}
	return false;
}

/**
 * A redirect expressed as the body the plan compiler already knows how to diff.
 *
 * `/user` is a 302 to `/user/<uid>` that rendered on every request (`x-worker-ms` 68.1 / 76.5 /
 * 226.9 at c=1 / 4 / 16 against a localhost VPS's 5 / 6 / 83). Synthesising the redirect into a
 * body reuses every existing guard: disagreeing renders refuse, the generation fences the key, the
 * session must agree, and `forgetWitness()` spends that on a write. A per-user `Location` differs
 * across sessions, so a shared plan refuses it and only the private key serves it.
 *
 * It is NUL-prefixed so no HTML render can be mistaken for it.
 */
export const REDIRECT_PLAN_PREFIX = '\u0000cfw-redirect\n';

/** the statuses a redirect plan may hold; a 304 carries no Location and is not one */
export function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** the plan body for a redirect */
export function redirectPlanBody(status: number, location: string): string {
	return `${REDIRECT_PLAN_PREFIX}${status}\n${location}`;
}

/** the status and target a redirect plan holds, or undefined when the plan is an ordinary page */
export function readRedirectPlan(body: string): { status: number; location: string } | undefined {
	if (!body.startsWith(REDIRECT_PLAN_PREFIX)) return undefined;
	const [status, ...rest] = body.slice(REDIRECT_PLAN_PREFIX.length).split('\n');
	const code = Number(status);
	const location = rest.join('\n');
	if (!isRedirectStatus(code) || location === '') return undefined;
	return { status: code, location };
}

/** what a response has to be before a plan may be compiled from it */
export interface PlanEligibilityInput {
	method: string;
	status: number;
	/** the object's own `x-cfw-cache` verdict */
	doCache: string;
	contentType?: string;
	/** every `Set-Cookie` line the response carries, compared against the request's own jar */
	setCookie: readonly string[];
	personalised: boolean;
	generation?: number;
	cookie: string;
	/** the `Location` header, when the response is a redirect; see {@link REDIRECT_PLAN_PREFIX} */
	location?: string;
}

/**
 * Whether one render may become a plan.
 *
 * The refusals of `putPage()` plus two: a request with no cookie identifies nobody, and an
 * anonymous request is already served by cheaper tiers.
 */
export function planEligibility(
	input: PlanEligibilityInput
): { ok: true } | { ok: false; reason: string } {
	if (input.method !== 'GET') return { ok: false, reason: `skip:${input.method.toLowerCase()}` };
	if (!input.personalised) return { ok: false, reason: 'skip:not-personalised' };
	if (input.cookie === '') return { ok: false, reason: 'skip:no-cookie' };
	const redirect = isRedirectStatus(input.status) && (input.location ?? '') !== '';
	if (input.status !== 200 && !redirect) return { ok: false, reason: `skip:${input.status}` };
	// `VERIFY` and `ASSEMBLED` are the shell tier: compiling them away saves the object hop and
	// the fragment render (the compile needs `x-cfw-roles`, which shell responses carry)
	if (
		input.doCache !== 'HIT' &&
		input.doCache !== 'RENDER' &&
		input.doCache !== 'VERIFY' &&
		input.doCache !== 'ASSEMBLED'
	) {
		return { ok: false, reason: `skip:${input.doCache}` };
	}
	if (input.generation === undefined) return { ok: false, reason: 'skip:no-generation' };
	// a rotated session ends the key's meaning; a re-sent cookie does not
	if (rotatesSession(input.cookie, input.setCookie)) {
		return { ok: false, reason: 'skip:set-cookie' };
	}
	// a redirect has no body to be HTML, and its whole content is the status and the Location
	if (!redirect && !(input.contentType ?? '').toLowerCase().includes('text/html')) {
		return { ok: false, reason: 'skip:not-html' };
	}
	return { ok: true };
}

/** the bindings the shared plan tier reads */
export type EdgePlanEnv = PageStoreEnv & { PAGE_KV?: PageKv };

/**
 * How long a cold-isolate read may sit in front of the object, in ms.
 *
 * A KV get costs 46-140 ms the first time a colo sees a key (hit or miss) and 4-5 ms after
 * (deployed paid, n=20 per arm), and a never-compiled plan key is always new, so an unbounded read
 * would put ~78 ms in front of a 12 ms object hop. 8 ms is above the warm read and far below the
 * cold one.
 */
export const COLD_READ_DEADLINE_MS = 8;

/**
 * Resolves `p`, or undefined once the deadline passes.
 *
 * A KV get cannot be cancelled, so the caller hands the late read to `waitUntil` and its answer
 * still warms this isolate.
 */
export function withDeadline<T>(p: Promise<T>, ms = COLD_READ_DEADLINE_MS): Promise<T | undefined> {
	return Promise.race([
		p,
		new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))
	]);
}

/**
 * Reads a plan compiled by another isolate, or undefined.
 *
 * It serves an isolate that knows the generation and has not seen this page, and is worth having
 * only inside {@link COLD_READ_DEADLINE_MS} (4-5 ms warm against the object's 12). It never throws;
 * an unreadable record is a miss.
 */
export async function readEdgePlan(
	env: EdgePlanEnv | undefined,
	site: string,
	generation: number,
	roles: string,
	path: string
): Promise<RenderPlan | undefined> {
	if (!pageKvEnabled(env) || !env?.PAGE_KV) return undefined;
	try {
		const raw = await env.PAGE_KV.get(
			edgePlanKvKey(site, generation, await cookieFingerprint(roles), path),
			'text'
		);
		if (raw === null) return undefined;
		const parsed = JSON.parse(raw) as RenderPlan;
		if (!Array.isArray(parsed?.ops) || typeof parsed?.slots !== 'object') return undefined;
		// the proofs are re-applied on the way in: a record this isolate did not compile is input
		if (unservableSlots(parsed).length > 0 || ownedOnlySlots(parsed).length > 0)
			return undefined;
		if (!generatorAgrees(parsed)) return undefined;
		// the headers are replayed to a visitor, so they cross the same boundary a stored page's do
		const headers = moduleHeaderRecord(parsed.headers);
		if (Object.keys(headers).length > 0) parsed.headers = headers;
		else delete parsed.headers;
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Mirrors a plan so another isolate does not have to compile it.
 *
 * The caller defers it with `ctx.waitUntil` (an awaited 97 KB write costs 12.5 ms before the
 * response leaves; deferred it costs 0).
 */
export async function writeEdgePlan(
	env: EdgePlanEnv | undefined,
	site: string,
	generation: number,
	roles: string,
	path: string,
	plan: RenderPlan
): Promise<boolean> {
	if (!pageKvEnabled(env) || !env?.PAGE_KV) return false;
	try {
		await env.PAGE_KV.put(
			edgePlanKvKey(site, generation, await cookieFingerprint(roles), path),
			JSON.stringify(plan),
			{ expirationTtl: EDGE_PLAN_KV_TTL_S }
		);
		return true;
	} catch {
		return false;
	}
}
