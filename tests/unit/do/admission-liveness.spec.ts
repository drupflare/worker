import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ADMISSION_LIVE_MS,
	admissionReclaims,
	admit,
	beatAdmission,
	holderAlive,
	reclaimAdmission,
	releaseAdmissionOwnedBy,
	resetAdmissionForTest
} from '../../../src/do/admission';

/** N6 and G12: a killed holder's slot comes back within one liveness window, and routes never wait behind a slice */
describe('admission liveness', () => {
	afterEach(() => {
		vi.useRealTimers();
		resetAdmissionForTest();
	});

	it('takes a holder that stopped beating to be dead after the liveness window', () => {
		expect(holderAlive({ beat: 0 }, ADMISSION_LIVE_MS)).toBe(true);
		expect(holderAlive({ beat: 0 }, ADMISSION_LIVE_MS + 1)).toBe(false);
	});

	it('reclaims the slot of a killed slice: a later admit is granted without waiting out the 5 minutes', async () => {
		vi.useFakeTimers();
		// a slice that is killed never reaches its finally: model it as a run that never settles
		void admit('slice:claim', () => new Promise<never>(() => undefined));
		await Promise.resolve();
		vi.advanceTimersByTime(ADMISSION_LIVE_MS + 1);
		const next = await admit('slice:claim-retry', async () => 'ran', { waitMs: 10 });
		expect(next.admitted).toBe(true);
	});

	it('gives a new instance of an object the slot its dead instance held, and no other object', async () => {
		void admit('route:/__updb', () => new Promise<never>(() => undefined), { owner: 'a' });
		await Promise.resolve();
		releaseAdmissionOwnedBy('b');
		const other = await admit('route:/x', async () => 'ran', { waitMs: 1 });
		expect(other.admitted).toBe(false);
		releaseAdmissionOwnedBy('a');
		const next = await admit('route:/__updb', async () => 'ran', { waitMs: 1 });
		expect(next.admitted).toBe(true);
	});

	it('frees the slot at once when a lost-slice marker proves the holder dead', async () => {
		void admit('slice:claim', () => new Promise<never>(() => undefined));
		await Promise.resolve();
		const before = admissionReclaims();
		expect(reclaimAdmission('slice:')).toBe(true);
		expect(admissionReclaims()).toBe(before + 1);
		expect(reclaimAdmission('slice:')).toBe(false);
	});

	it('answers a route behind a live slice at once instead of queueing it', async () => {
		void admit('slice:claim', () => new Promise<never>(() => undefined));
		await Promise.resolve();
		beatAdmission();
		const route = await admit('route:/user/login', async () => 'ran', { waitMs: 15_000 });
		expect(route).toMatchObject({ admitted: false, waitedMs: 0, heldBy: 'slice:claim' });
	});
	it('treats a slot handed to a waiter as alive, so the next arrival does not steal it', async () => {
		let release: () => void = () => undefined;
		const first = admit(
			'slice:first',
			() => new Promise<void>((resolve) => (release = resolve))
		);
		await Promise.resolve();
		void admit('slice:second', () => new Promise<never>(() => undefined), { waitMs: 15_000 });
		await Promise.resolve();
		release();
		await first;
		await Promise.resolve();
		const route = await admit('route:/', async () => 'ran', { waitMs: 15_000 });
		expect(route).toMatchObject({ admitted: false, heldBy: 'slice:second' });
	});
});
