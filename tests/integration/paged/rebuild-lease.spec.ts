import { describe, expect, it } from 'vitest';
import { REBUILD_LAST_KEY, STEP_JOB_KEY } from '../../../src/do/keys';
import { advanceRebuild, REBUILD_JOB, REBUILD_STEP } from '../../../src/do/rebuild';
import {
	acquireLease,
	LEASE_MAX_MS,
	releaseLease,
	type LeaseHost
} from '../../../src/do/slice-lease';
import { advanceStepJob } from '../../../src/do/stepper';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

// a stored job with a failure answers without booting PHP, so a run that is not refused returns fast
const seeded = (name: string, plan: string[]) =>
	JSON.stringify({
		name,
		plan,
		next: 0,
		startedAt: 0,
		failure: { reason: 'slice-lost', detail: 'seeded' }
	});

const host = (site: ServeDo) => site as any;
const leaseHost = (site: ServeDo) => site as unknown as LeaseHost;
const asSite = (site: ServeDo) => site as never;
const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;

describe('the object lease on the stepped job runner', () => {
	it('answers busy and touches nothing while another invocation holds the lease', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			const sentinel = { held: true };
			host(site).php = sentinel;
			site.metaSet(STEP_JOB_KEY, seeded('ab_lease_job', ['ab_lease_step']));
			site.metaSet(
				REBUILD_LAST_KEY,
				JSON.stringify({ state: 'done', kind: 'container', at: 1 })
			);
			const before = [site.metaGet(STEP_JOB_KEY), site.metaGet(REBUILD_LAST_KEY)];
			const lease = acquireLease(leaseHost(site));
			const outcome = await advanceStepJob(
				asSite(site),
				'ab_lease_job',
				async () => {
					throw new Error('plan ran under a held lease');
				},
				() => ''
			);
			const after = [site.metaGet(STEP_JOB_KEY), site.metaGet(REBUILD_LAST_KEY)];
			releaseLease(leaseHost(site), lease!);
			return {
				leased: lease !== undefined,
				outcome,
				same: host(site).php === sentinel,
				before,
				after
			};
		});
		expect(out.leased).toBe(true);
		expect(out.outcome).toEqual({ state: 'busy' });
		expect(out.same).toBe(true);
		expect(out.after).toEqual(out.before);
	});

	it('answers 202 busy from the rebuild job and keeps the interpreter while a lease is held', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			const sentinel = { held: true };
			host(site).php = sentinel;
			site.metaSet(STEP_JOB_KEY, seeded(REBUILD_JOB, [REBUILD_STEP]));
			const before = site.metaGet(STEP_JOB_KEY);
			const lease = acquireLease(leaseHost(site));
			const answer = await advanceRebuild(asSite(site));
			releaseLease(leaseHost(site), lease!);
			return {
				leased: lease !== undefined,
				answer,
				same: host(site).php === sentinel,
				job: [before, site.metaGet(STEP_JOB_KEY)],
				last: site.metaGet(REBUILD_LAST_KEY)
			};
		});
		expect(out.leased).toBe(true);
		expect(out.answer).toEqual({
			status: 202,
			body: { ok: true, done: false, busy: true, poll: '/__rebuild' },
			headers: { 'retry-after': '2' },
			open: true,
			busy: true
		});
		expect(out.same).toBe(true);
		expect(out.job[1]).toBe(out.job[0]);
		expect(out.last).toBeNull();
	});

	it('answers abandon 409 and advance 202 on the route while a lease is held, then frees', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
			vars(site)['REBUILD_STEPPED'] = '1';
			site.metaSet(STEP_JOB_KEY, seeded(REBUILD_JOB, [REBUILD_STEP]));
			const before = site.metaGet(STEP_JOB_KEY);
			const lease = acquireLease(leaseHost(site));
			const abandon = await site.fetch(new Request('https://do.local/__rebuild?abandon=1'));
			const abandoned = [abandon.status, await abandon.json()];
			const advance = await site.fetch(
				new Request('https://do.local/__rebuild?kind=container')
			);
			const advanced = [
				advance.status,
				await advance.json(),
				advance.headers.get('retry-after')
			];
			const job = [before, site.metaGet(STEP_JOB_KEY)];
			releaseLease(leaseHost(site), lease!);
			const freed = await site.fetch(new Request('https://do.local/__rebuild?abandon=1'));
			return {
				leased: lease !== undefined,
				abandoned,
				advanced,
				job,
				freed: await freed.json()
			};
		});
		expect(out.leased).toBe(true);
		expect(out.abandoned).toEqual([409, { ok: false, error: 'a slice is running; try again' }]);
		expect(out.advanced).toEqual([
			202,
			{ ok: true, done: false, busy: true, poll: '/__rebuild' },
			'2'
		]);
		expect(out.job[1]).toBe(out.job[0]);
		expect(out.freed).toEqual({ ok: true, abandoned: true });
	});

	it('releases the lease after a return and after a throw, so the next invocation runs', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			site.metaSet(STEP_JOB_KEY, seeded('ab_lease_job', ['ab_lease_step']));
			const first = await advanceStepJob(
				asSite(site),
				'ab_lease_job',
				async () => [],
				() => ''
			);
			const afterReturn = leaseHost(site).sliceLease;
			const thrown = await advanceStepJob(
				asSite(site),
				'ab_lease_throw',
				async () => {
					throw new Error('plan boom');
				},
				() => ''
			).catch((e: Error) => e.message);
			const afterThrow = leaseHost(site).sliceLease;
			const second = await advanceStepJob(
				asSite(site),
				'ab_lease_job',
				async () => [],
				() => ''
			);
			return {
				first: first.state,
				afterReturn,
				thrown,
				afterThrow,
				second: second.state
			};
		});
		expect(out.first).toBe('failed');
		expect(out.afterReturn).toBeUndefined();
		expect(out.thrown).toBe('plan boom');
		expect(out.afterThrow).toBeUndefined();
		expect(out.second).toBe('failed');
	});

	it('does not block on a lease older than LEASE_MAX_MS', async () => {
		const state = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			site.metaSet(STEP_JOB_KEY, seeded('ab_lease_job', ['ab_lease_step']));
			leaseHost(site).sliceLease = {
				id: 0,
				since: Date.now() - LEASE_MAX_MS - 1_000,
				bound: false
			};
			const outcome = await advanceStepJob(
				asSite(site),
				'ab_lease_job',
				async () => [],
				() => ''
			);
			return outcome.state;
		});
		expect(state).toBe('failed');
	});
});
