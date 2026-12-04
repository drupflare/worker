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
}

/** what a lease needs from the object */
export interface LeaseHost {
	sliceLease?: SliceLease;
	php?: unknown;
}

/** a lease this old belongs to an invocation that hung; the object's own limits end it sooner */
export const LEASE_MAX_MS = 5 * 60_000;

let nextId = 0;

/** takes the lease, or answers undefined when another invocation holds a live one */
export function acquireLease(host: LeaseHost): SliceLease | undefined {
	const held = host.sliceLease;
	if (held && Date.now() - held.since < LEASE_MAX_MS) return undefined;
	const lease: SliceLease = { id: ++nextId, since: Date.now(), bound: false };
	host.sliceLease = lease;
	return lease;
}

/** gives the lease back; a holder that was replaced as stale does not clear its successor's */
export function releaseLease(host: LeaseHost, lease: SliceLease): void {
	if (host.sliceLease === lease) host.sliceLease = undefined;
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
