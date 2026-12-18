import { describe, expect, it } from 'vitest';
import { runContinued, type ContinuedStep } from '../../../src/do/continuation';
import {
	acquireLease,
	awaitLeaseFree,
	bindLease,
	busyIfSliceRunning,
	LEASE_MAX_MS,
	releaseLease,
	runAsHolder,
	SliceInterpreterLost,
	unbindLease,
	type LeaseHost
} from '../../../src/do/slice-lease';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const owner = (site: ServeDo) => site as unknown as SitePhpDurableObject;

describe('a cold boot against the slice lease', () => {
	it('boots when no lease is held', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			await obj.ensurePhp();
			expect(obj.php).toBeDefined();
			expect(obj.bootCount).toBe(1);
		});
	});

	it('boots for the owner that holds the lease but has not bound it', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			acquireLease(obj);
			await obj.ensurePhp();
			expect(obj.php).toBeDefined();
			expect(obj.bootCount).toBe(1);
		});
	});

	it('refuses a replacement boot while a slice owns the object', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			acquireLease(obj);
			bindLease(obj);
			await expect(obj.ensurePhp()).rejects.toBeInstanceOf(SliceInterpreterLost);
			expect(obj.bootCount ?? 0).toBe(0);
		});
	});

	it('boots again once the slice has unbound', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			acquireLease(obj);
			bindLease(obj);
			unbindLease(obj);
			await obj.ensurePhp();
			expect(obj.php).toBeDefined();
			expect(obj.bootCount).toBe(1);
		});
	});

	it('never refuses under a stale lease', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			obj.sliceLease = { id: 0, since: Date.now() - LEASE_MAX_MS - 1, bound: true };
			await obj.ensurePhp();
			expect(obj.php).toBeDefined();
			expect(obj.bootCount).toBe(1);
		});
	});

	it('unbinds the lease when the slice throws', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			acquireLease(obj);
			let attempted = 0;
			const step: ContinuedStep = {
				fragment: '',
				polls: 1_000,
				attempt: { k: 1, polls: 1_000, lost: 0 },
				markAttempt: async () => {
					attempted += 1;
					throw new Error('storage gone');
				},
				onFinish: () => {},
				onCut: () => {},
				onNoState: () => {
					throw new Error('no state');
				}
			};
			await expect(runContinued(obj, step)).rejects.toThrow('storage gone');
			expect(attempted).toBe(1);
			expect(obj.sliceLease?.bound).toBe(false);
		});
	});
});

describe('only the lease holder drops the interpreter', () => {
	it('defers a drop from outside the holder, and releasing the lease performs it', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			await obj.ensurePhp();
			const lease = acquireLease(obj)!;
			obj.dropInterpreter();
			expect(obj.php).toBeDefined();
			expect(lease.dropAfter).toBe('dropInterpreter');
			releaseLease(obj, lease);
			expect(obj.php).toBeUndefined();
		});
	});

	it('drops at once inside the holder', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			await obj.ensurePhp();
			const lease = acquireLease(obj)!;
			await runAsHolder(lease, async () => {
				obj.dropInterpreter();
			});
			expect(obj.php).toBeUndefined();
			expect(lease.dropAfter).toBeUndefined();
			releaseLease(obj, lease);
		});
	});

	it('defers a direct assignment of undefined from outside the holder', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			await obj.ensurePhp();
			const lease = acquireLease(obj)!;
			obj.php = undefined;
			expect(obj.php).toBeDefined();
			expect(lease.dropAfter).toMatch(/\S/);
			releaseLease(obj, lease);
			expect(obj.php).toBeUndefined();
		});
	});

	it('drops at once with no lease held', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const obj = owner(site);
			await obj.ensurePhp();
			obj.dropInterpreter();
			expect(obj.php).toBeUndefined();
			await obj.ensurePhp();
			obj.php = undefined;
			expect(obj.php).toBeUndefined();
		});
	});
});

describe('a route waits for a held slice up to its bound', () => {
	it('returns at once when no lease is held', async () => {
		expect(await awaitLeaseFree({}, 1_000)).toBe(true);
	});

	it('returns true once the lease is released inside the bound', async () => {
		const host: LeaseHost = {};
		acquireLease(host);
		setTimeout(() => releaseLease(host, host.sliceLease!), 20);
		expect(await awaitLeaseFree(host, 1_000)).toBe(true);
	});

	it('returns false when the lease is still held at the bound', async () => {
		const host: LeaseHost = {};
		acquireLease(host);
		expect(await awaitLeaseFree(host, 30)).toBe(false);
		expect(host.sliceLease).toBeDefined();
	});
});

describe('the busy answer for a held slice', () => {
	it('answers 503 with a retry hint only while a live lease is held', async () => {
		const host: LeaseHost = {};
		expect(busyIfSliceRunning(host)).toBeUndefined();
		acquireLease(host);
		const res = busyIfSliceRunning(host)!;
		expect(res.status).toBe(503);
		expect(res.headers.get('retry-after')).toBe('5');
		expect(res.headers.get('x-cfw-busy')).toBe('slice');
		expect(await res.json()).toEqual({
			ok: false,
			error: 'busy',
			how: 'a stepped job slice holds the interpreter; retry'
		});
		host.sliceLease = { id: 0, since: Date.now() - LEASE_MAX_MS - 1, bound: false };
		expect(busyIfSliceRunning(host)).toBeUndefined();
	});
});
