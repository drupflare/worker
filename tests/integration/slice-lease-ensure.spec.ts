import { describe, expect, it } from 'vitest';
import { runContinued, type ContinuedStep } from '../../src/do/continuation';
import {
	acquireLease,
	bindLease,
	LEASE_MAX_MS,
	SliceInterpreterLost,
	unbindLease
} from '../../src/do/slice-lease';
import type { SitePhpDurableObject } from '../../src/site-do';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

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
