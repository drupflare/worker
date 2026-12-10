import { AsyncLocalStorage } from 'node:async_hooks';

/** state a request holds that a continuation cut cannot carry to the next invocation */
export type HeldState = 'lock-held' | 'tx-held';

/** a bridge that holds per-request state, released when the request ends */
export interface RequestHolder {
	release?(owner: number): void;
	holds?(owner: number): HeldState | undefined;
}

type Request = { owner: number; holders: Set<RequestHolder> };

const requests = new AsyncLocalStorage<Request>();
let issued = 0;

/**
 * Runs `fn` as one request. The outermost call opens the request and releases its owner when `fn`
 * settles, so a thrown run leaves no lock or open transaction behind. A call inside an open request
 * joins it, so every `_run()` of one parked request carries the same owner.
 */
export function inRequest<T>(fn: () => Promise<T>): Promise<T> {
	if (requests.getStore() !== undefined) return fn();
	const request: Request = { owner: ++issued, holders: new Set() };
	return requests.run(request, async () => {
		try {
			return await fn();
		} finally {
			for (const holder of request.holders) holder.release?.(request.owner);
		}
	});
}

/** the owner of the request this code runs in, or undefined outside any request */
export function requestOwner(): number | undefined {
	return requests.getStore()?.owner;
}

/** records that the open request may hold state in `holder`, which is released when it ends */
export function trackRequest(holder: RequestHolder): void {
	requests.getStore()?.holders.add(holder);
}

/** what the open request holds that a cut cannot carry, or undefined; a cut is refused while it is held */
export function requestHeld(): HeldState | undefined {
	const request = requests.getStore();
	if (request === undefined) return undefined;
	for (const holder of request.holders) {
		const held = holder.holds?.(request.owner);
		if (held !== undefined) return held;
	}
	return undefined;
}
