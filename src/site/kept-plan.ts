/**
 * A signed-in page answered from a plan the keeper holds for this session.
 *
 * Nothing here depends on what this isolate learned about the site earlier, so a view after any idle
 * time costs one keeper call.
 *
 * @module
 */
import { fenceStub } from '../do/fence';
import type { KeptAnswer, KeptPlan } from '../ops/edge/keeper-types';
import { cookieFingerprint, withDeadline } from '../ops/edge/plan';
import { planWitness } from '../ops/meters/auth-budget';
import { fillSlots, runPlan, volatileSamples } from '../ops/render-plan';
import type { Cms } from '../util/cms';

/** how long a plan serves from this isolate's memory before the keeper is asked again, in ms */
export const KEPT_TRUST_MS = 5_000;
/** a miss costs a whole render, so the keeper gets longer than its usual hop, in ms */
export const KEPT_DEADLINE_MS = 150;
const HELD_MAX = 64;
/** an admin page's plan can be near 2 MB, so the copies are bounded by size too */
export const KEPT_BYTES = 8_388_608;

type Held = Pick<KeptPlan, 'plan' | 'tokens'> & {
	id: string;
	generation: number;
	checkedAt: number;
};

const held = new Map<string, Held>();

/** what a kept plan answers with */
export type KeptPage = {
	html: string;
	headers: Record<string, string>;
	generation: number;
	from: 'kept' | 'keeper';
};

/** drops this isolate's copies for one visitor, so their next view asks the keeper */
export function forgetKept(site: string, cookie: string, cms: Cms): void {
	const prefix = `${site}\n${planWitness(cookie, cms)}\n`;
	for (const key of held.keys()) if (key.startsWith(prefix)) held.delete(key);
}

/** drops every copy; tests use it to stand for an isolate that was evicted */
export function resetKept(): void {
	held.clear();
}

function page(entry: Held, from: KeptPage['from']): KeptPage | undefined {
	// the renderer compiles its two renders in order, so the second sample is the newest text
	const values = fillSlots(entry.plan, {
		...entry.tokens,
		volatile: volatileSamples(entry.plan)
	});
	if (values === undefined) return undefined;
	return {
		html: runPlan(entry.plan, values),
		headers: entry.plan.headers ?? {},
		generation: entry.generation,
		from
	};
}

/** the page for one signed-in view, or undefined when it has to be rendered */
export async function readKeptPlan(
	env: { FENCE?: DurableObjectNamespace },
	site: string,
	path: string,
	cookie: string,
	cms: Cms,
	now: number = Date.now()
): Promise<KeptPage | undefined> {
	const witness = planWitness(cookie, cms);
	const stub = fenceStub(env, site);
	if (witness === '' || stub === undefined) return undefined;
	const key = `${site}\n${witness}\n${path}`;
	const mine = held.get(key);
	if (mine && now - mine.checkedAt < KEPT_TRUST_MS) return page(mine, 'kept');
	const session = await cookieFingerprint(witness);
	const asked = stub
		.fetch('https://fence/get', {
			method: 'POST',
			body: JSON.stringify({ session, path, have: mine?.id ?? '' })
		})
		.then((res) => (res.ok ? (res.json() as Promise<KeptAnswer>) : undefined))
		.catch(() => undefined);
	const answer = await withDeadline(asked, KEPT_DEADLINE_MS);
	if (answer?.state !== 'valid') {
		held.delete(key);
		return undefined;
	}
	const body = answer.held ?? (mine?.id === answer.id ? mine : undefined);
	if (body === undefined) return undefined;
	const entry: Held = {
		plan: body.plan,
		tokens: body.tokens,
		id: answer.id,
		generation: answer.generation,
		checkedAt: now
	};
	held.delete(key);
	held.set(key, entry);
	let bytes = keptBytes();
	for (const [oldest, other] of held) {
		if (held.size <= 1 || (held.size <= HELD_MAX && bytes <= KEPT_BYTES)) break;
		bytes -= size(other);
		held.delete(oldest);
	}
	return page(entry, 'keeper');
}

function size(entry: Held): number {
	let n = 0;
	for (const op of entry.plan.ops) if (op[0] === 't') n += op[1].length;
	return n;
}

/** the markup this isolate's copies hold */
export function keptBytes(): number {
	let n = 0;
	for (const entry of held.values()) n += size(entry);
	return n;
}
