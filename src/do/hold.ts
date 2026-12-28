/** the longest a held request waits for known work when `REBUILD_HOLD_MS` is unset; under the 10 s a client gives up at */
const HOLD_MS = 8_000;
/** how often a held request checks its work again */
export const HOLD_POLL_MS = 250;

/** how long a held request waits for known work; `REBUILD_HOLD_MS` overrides it */
export function holdBudgetMs(env: { REBUILD_HOLD_MS?: string | number } | undefined): number {
	const n = Number(env?.REBUILD_HOLD_MS);
	return Number.isFinite(n) && n >= 0 ? n : HOLD_MS;
}

/** whether a refused request can be sent again: a buffered body always can, a streamed one only while unread */
export function resendable(buffered: boolean, request: Request): boolean {
	return buffered || !request.bodyUsed;
}

/** waits while `busy` holds, up to `budgetMs`; true when it cleared in time */
export async function holdWhile(busy: () => boolean, budgetMs: number): Promise<boolean> {
	const until = Date.now() + budgetMs;
	while (busy()) {
		if (Date.now() >= until) return false;
		await new Promise<void>((resolve) => setTimeout(resolve, HOLD_POLL_MS));
	}
	return true;
}
