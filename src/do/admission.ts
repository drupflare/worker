import { AsyncLocalStorage } from 'node:async_hooks';
import type { SiteEnv } from '../env';

/** what an admit returns: the run's value, or a refusal because the slot stayed taken past the wait */
export type Admission<T> =
	| { admitted: true; value: T; waitedMs: number }
	| { admitted: false; waitedMs: number; heldBy: string | undefined };

type Slot = { label: string; since: number; beat: number; owner: string | undefined };
type Waiter = {
	label: string;
	owner: string | undefined;
	grant: (taken: Slot) => void;
	timer: ReturnType<typeof setTimeout>;
};
type Outcome = { granted: true; taken: Slot } | { granted: false; heldBy: string | undefined };

const DEFAULT_WAIT_MS = 15_000;

/** a holder this old is gone: a reset that kills a run never runs its `finally`, and the isolate outlives the object */
export const ADMISSION_MAX_MS = 5 * 60_000;

let slot: Slot | undefined;
const queue: Waiter[] = [];
const nested = new AsyncLocalStorage<true>();
let admitted = 0;
let rejected = 0;
let waitedMsMax = 0;

/** runs `run` once the isolate's one slot is free, first come first served; a wait past `waitMs` is refused */
export async function admit<T>(
	label: string,
	run: () => Promise<T>,
	options?: { waitMs?: number; owner?: string }
): Promise<Admission<T>> {
	// a nested admit queued behind its own holder would wait forever
	if (nested.getStore() !== undefined) return { admitted: true, value: await run(), waitedMs: 0 };

	if (
		slot !== undefined &&
		(Date.now() - slot.since > ADMISSION_MAX_MS || !holderAlive(slot, Date.now()))
	)
		slot = undefined;
	// a route never waits behind a slice: it is answered at once and retries, so visitors are not held
	if (slot !== undefined && slot.label.startsWith('slice:') && label.startsWith('route:'))
		return { admitted: false, waitedMs: 0, heldBy: slot.label };
	let waitedMs = 0;
	let mine: Slot;
	if (slot === undefined) {
		mine = slot = { label, owner: options?.owner, since: Date.now(), beat: Date.now() };
	} else {
		const started = Date.now();
		const wait = options?.waitMs ?? DEFAULT_WAIT_MS;
		const outcome = await waitForSlot(label, options?.owner, wait);
		waitedMs = Date.now() - started;
		waitedMsMax = Math.max(waitedMsMax, waitedMs);
		if (!outcome.granted) {
			rejected++;
			return { admitted: false, waitedMs, heldBy: outcome.heldBy };
		}
		mine = outcome.taken;
	}

	admitted++;
	try {
		return { admitted: true, value: await nested.run(true, run), waitedMs };
	} finally {
		release(mine);
	}
}

/** admission counts and the holder, for `/serve-stats` */
export function admissionStats(): {
	admitted: number;
	rejected: number;
	waitedMsMax: number;
	heldBy: string | undefined;
	depth: number;
} {
	return { admitted, rejected, waitedMsMax, heldBy: slot?.label, depth: queue.length };
}

/** whether admission is on for this isolate; only the value `1` turns it on */
export function admissionOn(env: SiteEnv): boolean {
	return env.KEEL_ADMISSION === '1';
}

/** the longest an admit waits for the slot before it is refused; a non-positive or non-numeric value is the default */
export function admissionWaitMs(env: SiteEnv): number {
	const ms = Number(env.KEEL_ADMISSION_WAIT_MS);
	return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_WAIT_MS;
}

/** @internal clears the slot, the queue, its timers and the counts so a spec starts from none */
export function resetAdmissionForTest(): void {
	for (const waiter of queue) clearTimeout(waiter.timer);
	queue.length = 0;
	slot = undefined;
	admitted = 0;
	rejected = 0;
	waitedMsMax = 0;
}

/**
 * Marks a slot held by this object as dead. A reset skips the holder's `finally` while module scope
 * survives it, so a new instance of the same object is proof that the old holder is gone.
 */
export function releaseAdmissionOwnedBy(owner: string): void {
	if (slot?.owner !== owner) return;
	slot.beat = 0;
	slot.since = 0;
}

function waitForSlot(label: string, owner: string | undefined, waitMs: number): Promise<Outcome> {
	// timers, not Date.now(): the clock does not move across synchronous PHP
	return new Promise((resolve) => {
		const waiter: Waiter = {
			label,
			owner,
			grant: (taken) => {
				clearTimeout(waiter.timer);
				resolve({ granted: true, taken });
			},
			timer: setTimeout(() => {
				const at = queue.indexOf(waiter);
				if (at >= 0) queue.splice(at, 1);
				resolve({ granted: false, heldBy: slot?.label });
			}, waitMs)
		};
		queue.push(waiter);
	});
}

function release(mine: Slot): void {
	// a holder that outlived its reclaim must not free the slot a later run took
	if (slot !== mine) return;
	const next = queue.shift();
	if (next === undefined) {
		slot = undefined;
		return;
	}
	slot = { label: next.label, owner: next.owner, since: Date.now(), beat: Date.now() };
	next.grant(slot);
}

/** N6: a holder that has not reached an await for this long is taken to be dead (a wall kill skips `finally`) */
export const ADMISSION_LIVE_MS = 20_000;

/** N6: the slot's holder is alive while it keeps reaching await boundaries */
export function holderAlive(held: { beat: number }, now: number): boolean {
	return now - held.beat <= ADMISSION_LIVE_MS;
}

/** N6: called by a slice at each await boundary, the only points where a waiter can look */
export function beatAdmission(): void {
	if (slot !== undefined) slot.beat = Date.now();
}

/** N6: frees the slot when its label starts with `prefix`; a lost-slice marker proves the holder dead */
export function reclaimAdmission(prefix: string): boolean {
	if (slot === undefined || !slot.label.startsWith(prefix)) return false;
	slot = undefined;
	reclaimed++;
	return true;
}

let reclaimed = 0;

/** N6: reclaims since the isolate started, for `/serve-stats` */
export function admissionReclaims(): number {
	return reclaimed;
}
