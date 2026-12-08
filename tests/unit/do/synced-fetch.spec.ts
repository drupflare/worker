import { describe, expect, it } from 'vitest';
import { SliceStalled, syncedFetch, withCancellingDeadline } from '../../../src/do/deadline';

/** N16 and section 9 Q8 */
describe('the park fetch', () => {
	it('commits the pending set before it fetches, and reports both waits', async () => {
		const order: string[] = [];
		const notes: number[][] = [];
		const f = syncedFetch(
			async () => void order.push('sync'),
			(async () => (order.push('fetch'), new Response('ok'))) as unknown as typeof fetch,
			new AbortController().signal,
			(a, b) => notes.push([a, b])
		);
		await f('https://x.invalid/');
		expect(order).toEqual(['sync', 'fetch']);
		expect(notes).toHaveLength(1);
	});

	it('does not start the fetch once the deadline has aborted the run', async () => {
		const controller = new AbortController();
		controller.abort(new Error('deadline'));
		let fetched = false;
		const f = syncedFetch(
			async () => undefined,
			(async () => ((fetched = true), new Response())) as unknown as typeof fetch,
			controller.signal,
			() => undefined
		);
		await expect(f('https://x.invalid/')).rejects.toThrow('deadline');
		expect(fetched).toBe(false);
	});

	it('aborts the work it bounds when the deadline fires, so a late continuation sees the signal', async () => {
		let seen: AbortSignal | undefined;
		await expect(
			withCancellingDeadline(
				(signal) => ((seen = signal), new Promise<never>(() => undefined)),
				20,
				'run'
			)
		).rejects.toBeInstanceOf(SliceStalled);
		expect(seen?.aborted).toBe(true);
	});
});
