import { describe, expect, it } from 'vitest';
import { deadlineMs, SliceStalled, withDeadline } from '../../../src/do/deadline';

/** M2 (follow-up 7): a wait the platform never settles fails the slice typed, inside its deadline */
describe('withDeadline', () => {
	it('fails a never-settling wait with SliceStalled inside the deadline', async () => {
		const t = Date.now();
		const stalled = withDeadline(new Promise<never>(() => undefined), 50, 'boot');
		await expect(stalled).rejects.toBeInstanceOf(SliceStalled);
		await expect(
			withDeadline(new Promise<never>(() => undefined), 50, 'probe')
		).rejects.toMatchObject({ phase: 'probe', ms: 50 });
		expect(Date.now() - t).toBeLessThan(1_000);
	});

	it('passes a settled value and a rejection through unchanged', async () => {
		await expect(withDeadline(Promise.resolve(7), 50, 'boot')).resolves.toBe(7);
		await expect(
			withDeadline(Promise.reject(new RangeError('x')), 50, 'boot')
		).rejects.toBeInstanceOf(RangeError);
	});

	it('reads a whole-millisecond override and ignores anything else', () => {
		expect(
			deadlineMs({ KEEL_BOOT_DEADLINE_MS: '3000' } as never, 'KEEL_BOOT_DEADLINE_MS', 12_000)
		).toBe(3_000);
		expect(
			deadlineMs({ KEEL_BOOT_DEADLINE_MS: 'soon' } as never, 'KEEL_BOOT_DEADLINE_MS', 12_000)
		).toBe(12_000);
		expect(deadlineMs(undefined, 'KEEL_BOOT_DEADLINE_MS', 12_000)).toBe(12_000);
	});
});
