import { AsyncLocalStorage } from 'node:async_hooks';
import { isNavigation, warmingResponse } from '../ops/warm/page';

/** an interpreter a slice booted is gone, and a replacement would boot over the old one's state */
export class SliceInterpreterLost extends Error {
	constructor(readonly detail: string) {
		super(`the slice's interpreter is gone: ${detail}`);
		this.name = 'SliceInterpreterLost';
	}
}

/** the one stepped-job invocation that owns the object's interpreter */
export interface SliceLease {
	/** distinguishes one holder from the next, so a stale release is a no-op */
	id: number;
	/** `Date.now()` at acquire; a lease older than {@link LEASE_MAX_MS} is stale */
	since: number;
	/** true from the slice's boot to the slice's end; a cold boot by anyone in that span is refused */
	bound: boolean;
	/** the first caller whose drop of the interpreter was deferred to the lease's release */
	dropAfter?: string;
}

/** what a lease needs from the object */
export interface LeaseHost {
	sliceLease?: SliceLease;
	php?: unknown;
	/** drops the interpreter; the lease may defer it */
	dropInterpreter?(): void;
}

/** a lease this old belongs to an invocation that hung; the object's own limits end it sooner */
export const LEASE_MAX_MS = 5 * 60_000;

let nextId = 0;

const holder = new AsyncLocalStorage<SliceLease>();

/** runs `fn` as the holder of `lease`, so the drops it makes are not deferred */
export function runAsHolder<T>(lease: SliceLease, fn: () => Promise<T>): Promise<T> {
	return holder.run(lease, fn);
}

/** whether the code running now belongs to the holder of the object's live lease */
export function isHolder(host: LeaseHost): boolean {
	const lease = host.sliceLease;
	return lease !== undefined && holder.getStore() === lease;
}

/** records a non-holder's drop for the lease's release; false when the drop may happen now */
export function deferDrop(host: LeaseHost, caller: string): boolean {
	if (!leaseHeld(host) || isHolder(host)) return false;
	host.sliceLease!.dropAfter ??= caller;
	return true;
}

/** the 503 a route answers while a stepped slice holds the interpreter; undefined when none does */
export function busyIfSliceRunning(host: LeaseHost): Response | undefined {
	return leaseHeld(host) ? busyResponse() : undefined;
}

/** the answer for a route that waited out the slice bound on a held lease: the loading page for a navigation */
export function busyResponse(request?: Request): Response {
	if (isNavigation(request))
		return warmingResponse({
			stage: 'rendering',
			retryAfterSeconds: 5,
			request,
			headers: { 'x-cfw-busy': 'slice' }
		});
	return Response.json(
		{ ok: false, error: 'busy', how: 'a stepped job slice holds the interpreter; retry' },
		{ status: 503, headers: { 'retry-after': '5', 'x-cfw-busy': 'slice' } }
	);
}

/** polls between checks of a held lease */
const LEASE_POLL_MS = 20;

/** waits up to `maxMs` for a live lease to end; false when it is still held at the bound */
export async function awaitLeaseFree(host: LeaseHost, maxMs: number): Promise<boolean> {
	const until = Date.now() + maxMs;
	while (leaseHeld(host)) {
		if (Date.now() >= until) return false;
		await new Promise<void>((resolve) => setTimeout(resolve, LEASE_POLL_MS));
	}
	return true;
}

/** takes the lease, or answers undefined when another invocation holds a live one */
export function acquireLease(host: LeaseHost): SliceLease | undefined {
	const held = host.sliceLease;
	if (held && Date.now() - held.since < LEASE_MAX_MS) return undefined;
	const lease: SliceLease = { id: ++nextId, since: Date.now(), bound: false };
	host.sliceLease = lease;
	return lease;
}

/**
 * Gives the lease back and performs a drop deferred to it. Returns the caller of that drop, or
 * undefined. A holder that was replaced as stale does not clear its successor's, and its deferred
 * drop is not performed.
 */
export function releaseLease(host: LeaseHost, lease: SliceLease): string | undefined {
	if (host.sliceLease !== lease) return undefined;
	host.sliceLease = undefined;
	if (lease.dropAfter === undefined) return undefined;
	host.dropInterpreter?.();
	return lease.dropAfter;
}

/** whether a live lease is held, which a route that would drop or replace the interpreter checks */
export function leaseHeld(host: LeaseHost): boolean {
	const held = host.sliceLease;
	return held !== undefined && Date.now() - held.since < LEASE_MAX_MS;
}

/** marks that the holder has an interpreter, so losing it is a typed failure and not a reboot */
export function bindLease(host: LeaseHost): void {
	if (host.sliceLease) host.sliceLease.bound = true;
}

/** ends the bound span when the slice that booted the interpreter is over, so the next slice may boot */
export function unbindLease(host: LeaseHost): void {
	if (host.sliceLease) host.sliceLease.bound = false;
}

/** whether a bound lease has no interpreter behind it */
export function interpreterLost(host: LeaseHost): boolean {
	return leaseHeld(host) && host.sliceLease!.bound && host.php === undefined;
}

/** a paged session boots one interpreter; a second boot would read the first one's memory and pager */
export function assertSessionFree(elastic: { bound?: boolean } | undefined): void {
	if (elastic?.bound) {
		throw new SliceInterpreterLost('a paged session already booted its interpreter');
	}
}
