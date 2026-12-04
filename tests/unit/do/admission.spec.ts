import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ADMISSION_MAX_MS,
	admissionOn,
	admissionStats,
	admissionWaitMs,
	admit,
	resetAdmissionForTest
} from '../../../src/do/admission';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, string | number>) => vars as unknown as SiteEnv;

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => resetAdmissionForTest());

describe('admit', () => {
	it('never overlaps two admitted runs', async () => {
		let running = 0;
		let max = 0;
		const gate = deferred();
		const body = async () => {
			running++;
			max = Math.max(max, running);
			await gate.promise;
			running--;
		};
		const a = admit('a', body);
		const b = admit('b', body);
		await flush();
		expect(running).toBe(1);
		gate.resolve();
		await Promise.all([a, b]);
		expect(max).toBe(1);
	});

	it('admits waiters in arrival order', async () => {
		const gate = deferred();
		const order: string[] = [];
		const hold = admit('hold', () => gate.promise);
		const waiters = ['a', 'b', 'c'].map((name) =>
			admit(name, async () => {
				order.push(name);
			})
		);
		gate.resolve();
		await Promise.all([hold, ...waiters]);
		expect(order).toEqual(['a', 'b', 'c']);
	});

	it('refuses a waiter past its wait, names the holder, and never takes the slot later', async () => {
		const gate = deferred();
		let lateRan = false;
		const hold = admit('object-1', () => gate.promise);
		const late = await admit(
			'object-2',
			async () => {
				lateRan = true;
			},
			{ waitMs: 5 }
		);
		expect(late).toMatchObject({ admitted: false, heldBy: 'object-1' });
		expect(admissionStats().depth).toBe(0);
		gate.resolve();
		await hold;
		await flush();
		expect(lateRan).toBe(false);
		expect(admissionStats().heldBy).toBeUndefined();
		expect(await admit('object-3', async () => 'next', { waitMs: 5 })).toEqual({
			admitted: true,
			value: 'next',
			waitedMs: 0
		});
	});

	it('releases the slot to the next waiter when the callback throws', async () => {
		const gate = deferred();
		const hold = admit('a', async () => {
			await gate.promise;
			throw new Error('boom');
		});
		const next = admit('b', async () => 'ok', { waitMs: 1000 });
		gate.resolve();
		await expect(hold).rejects.toThrow('boom');
		expect(await next).toMatchObject({ admitted: true, value: 'ok' });
	});

	it('runs a nested admit directly instead of queueing behind its own holder', async () => {
		const outer = await admit('outer', async () =>
			admit('outer', async () => 'inner', { waitMs: 5 })
		);
		expect(outer).toMatchObject({ admitted: true, value: { admitted: true, value: 'inner' } });
	});

	it('shares one slot across labels from the same module', async () => {
		const gate = deferred();
		const a = admit('object-a', () => gate.promise);
		expect(await admit('object-b', async () => 'b', { waitMs: 5 })).toMatchObject({
			admitted: false,
			heldBy: 'object-a'
		});
		gate.resolve();
		await a;
	});

	it('reclaims a slot whose holder never ended, and a late end of that holder keeps the new one', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const abandoned = deferred();
			const dead = admit('dead-slice', () => abandoned.promise);
			expect(admissionStats().heldBy).toBe('dead-slice');
			expect(await admit('early', async () => 'x', { waitMs: 5 })).toMatchObject({
				admitted: false
			});
			vi.setSystemTime(Date.now() + ADMISSION_MAX_MS + 1);
			const fresh = deferred();
			const live = admit('live-slice', () => fresh.promise);
			await flush();
			expect(admissionStats().heldBy).toBe('live-slice');
			abandoned.resolve();
			await dead;
			expect(admissionStats().heldBy).toBe('live-slice');
			fresh.resolve();
			await live;
			expect(admissionStats().heldBy).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it('counts admitted and refused runs, the longest wait, and the queue depth', async () => {
		const gate = deferred();
		const hold = admit('hold', () => gate.promise);
		const refused = await admit('late', async () => {}, { waitMs: 5 });
		const queued = admit('queued', async () => 'q', { waitMs: 1000 });
		expect(admissionStats()).toMatchObject({
			admitted: 1,
			rejected: 1,
			heldBy: 'hold',
			depth: 1
		});
		gate.resolve();
		const q = await queued;
		await hold;
		expect(admissionStats()).toMatchObject({
			admitted: 2,
			rejected: 1,
			heldBy: undefined,
			depth: 0,
			waitedMsMax: Math.max(refused.waitedMs, q.waitedMs)
		});
	});
});

describe('admission env', () => {
	it('is on only for the value 1', () => {
		expect(admissionOn(env({ KEEL_ADMISSION: '1' }))).toBe(true);
		expect(admissionOn(env({ KEEL_ADMISSION: '0' }))).toBe(false);
		expect(admissionOn(env({}))).toBe(false);
	});

	it('reads the wait in ms and falls back to 15000 for anything that is not a positive number', () => {
		expect(admissionWaitMs(env({}))).toBe(15_000);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: '' }))).toBe(15_000);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: 'soon' }))).toBe(15_000);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: '0' }))).toBe(15_000);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: '-5' }))).toBe(15_000);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: '250' }))).toBe(250);
		expect(admissionWaitMs(env({ KEEL_ADMISSION_WAIT_MS: 300 }))).toBe(300);
	});
});
