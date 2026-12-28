import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { RENDER_JOB_KEY, STEP_JOB_KEY } from '../../../src/do/keys';

const stepper = vi.hoisted(() => ({
	advanceStepJob: vi.fn(),
	abandonStepJob: vi.fn(),
	abandonStepJobStaged: vi.fn(),
	clearStepJob: vi.fn()
}));
vi.mock('../../../src/do/stepper', async (original) => ({
	...(await original<typeof import('../../../src/do/stepper')>()),
	...stepper
}));

const { advanceRenderJob, RenderPending, renderJobAlarmDue, renderJobStats, renderViaJob } =
	await import('../../../src/do/render-job');

const NOW = 1_000_000;
const MAX_AGE = 301_000;

/** a site with the slot and owner records the render job reads; `clock.now` moves its age */
function fakeSite(
	slot: { name: string; startedAt: number } | undefined,
	owner?: string,
	clock = { now: NOW }
) {
	const meta = new Map<string, string>();
	if (slot) meta.set(STEP_JOB_KEY, JSON.stringify(slot));
	if (owner !== undefined)
		meta.set(RENDER_JOB_KEY, JSON.stringify({ key: owner, startedAt: NOW }));
	const sealed = new Map<string, string>();
	const gen = { value: 1 };
	return {
		meta,
		clock,
		gen,
		env: { KEEL_TRACE: '1' },
		nowMs: () => clock.now,
		generation: () => gen.value,
		isolateNow: () => 0,
		heapNow: () => 0,
		metaGet: (k: string) => meta.get(k) ?? null,
		metaSet: (k: string, v: string) => void meta.set(k, v),
		secretStore: () => ({
			sealed: {
				get: (k: string) => sealed.get(k),
				put: (k: string, v: string) => void sealed.set(k, v)
			}
		}),
		sql: { exec: () => ({ toArray: () => [] }) },
		setAlarmAt: vi.fn(async () => undefined)
	};
}

type FakeSite = ReturnType<typeof fakeSite>;

const visitor = { path: '/', origin: 'https://site.test', request: { method: 'GET' } };
const refusal = new GrowthRefused(undefined, new Error('refused'), true, true);

/** a stored step job with three steps, `next` of them committed */
const stepped = (next: number, extra: Record<string, unknown> = {}) => ({
	name: 'cfw_render',
	plan: ['render', 'render', 'render'],
	next,
	startedAt: NOW,
	added: ['a', 'b'],
	...extra
});

/** the first request of the visitor, which records the owner key a later request must match */
async function startJobFor(site: FakeSite): Promise<void> {
	stepper.advanceStepJob.mockResolvedValueOnce({
		state: 'more',
		job: {},
		steps: 0,
		why: 'budget'
	});
	await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBeInstanceOf(
		RenderPending
	);
}

let logSpy: ReturnType<typeof vi.spyOn>;

/** the `keel:` trace lines written since the test began */
const traceLines = (): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0]));

beforeEach(() => {
	vi.clearAllMocks();
	logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('renderViaJob while the slot is held', () => {
	it('answers a visitor pending while another visitor render job holds the slot', async () => {
		const site = fakeSite(
			{ name: 'cfw_render', startedAt: NOW - 1_000 },
			'owner-of-another-visit'
		);
		await expect(
			renderViaJob(site as never, visitor, () => '', refusal)
		).rejects.toBeInstanceOf(RenderPending);
		expect(stepper.advanceStepJob).not.toHaveBeenCalled();
		expect(stepper.abandonStepJob).not.toHaveBeenCalled();
		expect(site.meta.get(RENDER_JOB_KEY)).toContain('owner-of-another-visit');
	});

	it('keeps the refusal when another kind of stepped job holds the slot', async () => {
		const site = fakeSite({ name: 'cfw_rebuild', startedAt: NOW - 1_000 });
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBe(refusal);
		expect(stepper.advanceStepJob).not.toHaveBeenCalled();
	});
});

describe('renderViaJob past the age ceiling', () => {
	it("resumes the owner's job at the step it reached and keeps its steps", async () => {
		const clock = { now: NOW };
		const site = fakeSite(undefined, undefined, clock);
		await startJobFor(site);
		site.meta.set(STEP_JOB_KEY, JSON.stringify(stepped(2)));
		clock.now = NOW + MAX_AGE;
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'more',
			job: {},
			steps: 0,
			why: 'budget'
		});
		const resumed = renderJobStats().resumed;

		await expect(
			renderViaJob(site as never, visitor, () => '', refusal)
		).rejects.toBeInstanceOf(RenderPending);

		expect(stepper.abandonStepJobStaged).not.toHaveBeenCalled();
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(2);
		expect(JSON.parse(site.meta.get(STEP_JOB_KEY)!)).toMatchObject({
			next: 2,
			plan: ['render', 'render', 'render'],
			added: ['a', 'b'],
			startedAt: NOW + MAX_AGE
		});
		expect(renderJobStats().resumed).toBe(resumed + 1);
		const line = traceLines().find((l) => l.includes('render-job-resumed'));
		expect(line).toContain('"step":2');
		expect(line).toContain(`"ageMs":${MAX_AGE}`);
	});

	it.each([{ idle: 2 }, { escalated: true }])(
		'abandons a stuck job %j with the stale reason and does not resume it',
		async (cont) => {
			const clock = { now: NOW };
			const site = fakeSite(undefined, undefined, clock);
			await startJobFor(site);
			site.meta.set(STEP_JOB_KEY, JSON.stringify(stepped(1, { cont })));
			clock.now = NOW + MAX_AGE;
			stepper.advanceStepJob.mockResolvedValueOnce({
				state: 'more',
				job: {},
				steps: 0,
				why: 'budget'
			});
			const resumed = renderJobStats().resumed;
			const stale = renderJobStats().endedBy['render-job-stale'] ?? 0;

			await expect(
				renderViaJob(site as never, visitor, () => '', refusal)
			).rejects.toBeInstanceOf(RenderPending);

			expect(stepper.abandonStepJobStaged).toHaveBeenCalledWith(site, 'render-job-stale');
			expect(renderJobStats().resumed).toBe(resumed);
			expect(renderJobStats().endedBy['render-job-stale']).toBe(stale + 1);
			expect(renderJobStats().lastDetail).toBe(`age ${MAX_AGE} ms, met by /`);
		}
	);

	it('abandons a stale job another owner holds and starts over', async () => {
		const site = fakeSite(
			{ name: 'cfw_render', startedAt: NOW - MAX_AGE },
			'owner-of-another-visit'
		);
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'more',
			job: {},
			steps: 0,
			why: 'budget'
		});
		const resumed = renderJobStats().resumed;

		await expect(
			renderViaJob(site as never, visitor, () => '', refusal)
		).rejects.toBeInstanceOf(RenderPending);

		expect(stepper.abandonStepJobStaged).toHaveBeenCalledWith(site, 'render-job-stale');
		expect(renderJobStats().resumed).toBe(resumed);
		expect(site.meta.get(RENDER_JOB_KEY)).not.toContain('owner-of-another-visit');
	});
});

describe('renderViaJob when the job throws', () => {
	it('abandons through the staged path and traces the route with the thrown message', async () => {
		stepper.advanceStepJob.mockRejectedValueOnce(new Error('boom in the render'));
		const site = fakeSite(undefined);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toThrow(
			'boom in the render'
		);
		expect(stepper.abandonStepJobStaged).toHaveBeenCalledWith(site, 'render-job-threw');
		expect(stepper.abandonStepJob).not.toHaveBeenCalled();
		expect(renderJobStats().lastDetail).toBe('boom in the render');
		const line = traceLines().find((l) => l.includes('render-job-abandoned'));
		expect(line).toContain('"path":"/"');
		expect(line).toContain('boom in the render');
	});
});

describe('the alarm advances a render job a request cut', () => {
	const other = {
		path: '/',
		origin: 'https://site.test',
		request: { method: 'GET', cookie: 'sid=other' }
	};
	const later = new GrowthRefused(undefined, new Error('refused again'), true, true);
	const cutJob = { ...stepped(0), plan: ['render'], cont: { epoch: 1, slices: 1 } };

	/** the stored cut job, as the request that started it left it */
	const cutSlot = (site: FakeSite) => site.meta.set(STEP_JOB_KEY, JSON.stringify(cutJob));

	beforeEach(() => {
		stepper.clearStepJob.mockImplementation((s: FakeSite) => void s.meta.delete(STEP_JOB_KEY));
	});

	it('does nothing before the first slice has cut', async () => {
		const site = fakeSite(undefined);
		await startJobFor(site);
		site.meta.set(STEP_JOB_KEY, JSON.stringify({ ...cutJob, cont: undefined }));
		expect(renderJobAlarmDue(site as never)).toBe(false);
		expect(await advanceRenderJob(site as never)).toEqual({ state: 'idle' });
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(1);
	});

	it('advances a cut job with no request, and hands its reply to the owner only', async () => {
		const site = fakeSite(undefined);
		await startJobFor(site);
		cutSlot(site);
		const page = { ok: true, html: '<p>page</p>' };
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'done',
			job: {},
			steps: 1,
			reply: page
		});
		expect(renderJobAlarmDue(site as never)).toBe(true);
		expect(await advanceRenderJob(site as never)).toMatchObject({ state: 'done' });
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(2);

		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'more',
			job: {},
			steps: 0,
			why: 'budget'
		});
		await expect(renderViaJob(site as never, other, () => '', later)).rejects.toBeInstanceOf(
			RenderPending
		);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(3);

		expect(await renderViaJob(site as never, visitor, () => '', refusal)).toEqual(page);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(3);
	});

	it('hands the held reply to the owner once, then starts nothing for it', async () => {
		const site = fakeSite(undefined);
		await startJobFor(site);
		cutSlot(site);
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'done',
			job: {},
			steps: 1,
			reply: { ok: true }
		});
		await advanceRenderJob(site as never);
		await renderViaJob(site as never, visitor, () => '', refusal);
		const calls = stepper.advanceStepJob.mock.calls.length;
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'more',
			job: {},
			steps: 0,
			why: 'budget'
		});
		await expect(
			renderViaJob(site as never, visitor, () => '', refusal)
		).rejects.toBeInstanceOf(RenderPending);
		expect(stepper.advanceStepJob.mock.calls.length).toBe(calls + 1);
	});

	it('a failed alarm advance refuses the owner again without a new job', async () => {
		const site = fakeSite(undefined);
		await startJobFor(site);
		cutSlot(site);
		stepper.advanceStepJob.mockResolvedValueOnce({
			state: 'failed',
			job: {},
			steps: 0,
			reply: { reason: 'slice-lost', detail: 'x' }
		});
		await advanceRenderJob(site as never);
		const calls = stepper.advanceStepJob.mock.calls.length;
		await expect(renderViaJob(site as never, visitor, () => '', later)).rejects.toBe(later);
		expect(stepper.advanceStepJob.mock.calls.length).toBe(calls);
	});

	it('the request that starts a job arms the alarm', async () => {
		const site = fakeSite(undefined);
		await startJobFor(site);
		expect(site.setAlarmAt).toHaveBeenCalled();
	});
});

describe('renderViaJob after a job ended without an answer', () => {
	const COOLDOWN = 600_000;
	const later = new GrowthRefused(undefined, new Error('refused again'), true, true);
	const other = {
		path: '/',
		origin: 'https://site.test',
		request: { method: 'GET', cookie: 'sid=other' }
	};
	const refusedOutcome = { state: 'refused', job: {}, steps: 0, step: 'render', error: refusal };
	const moreOutcome = { state: 'more', job: {}, steps: 0, why: 'budget' };

	it("starts no second job for a path whose job was refused, and answers this request's refusal", async () => {
		const site = fakeSite(undefined);
		stepper.advanceStepJob.mockResolvedValueOnce(refusedOutcome);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBe(refusal);
		const started = renderJobStats().started;

		await expect(renderViaJob(site as never, visitor, () => '', later)).rejects.toBe(later);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(1);
		expect(renderJobStats().started).toBe(started);
		expect(traceLines().some((l) => l.includes('render-job-cooled'))).toBe(true);
	});

	it('tries again once the cooldown has passed', async () => {
		const clock = { now: NOW };
		const site = fakeSite(undefined, undefined, clock);
		stepper.advanceStepJob.mockResolvedValueOnce(refusedOutcome);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBe(refusal);

		clock.now = NOW + COOLDOWN - 1;
		await expect(renderViaJob(site as never, visitor, () => '', later)).rejects.toBe(later);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(1);

		stepper.advanceStepJob.mockResolvedValueOnce(moreOutcome);
		clock.now = NOW + COOLDOWN;
		await expect(renderViaJob(site as never, visitor, () => '', later)).rejects.toBeInstanceOf(
			RenderPending
		);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(2);
	});

	it('tries again after the generation changes', async () => {
		const site = fakeSite(undefined);
		stepper.advanceStepJob.mockResolvedValueOnce(refusedOutcome);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBe(refusal);

		site.gen.value = 2;
		stepper.advanceStepJob.mockResolvedValueOnce(moreOutcome);
		await expect(renderViaJob(site as never, visitor, () => '', later)).rejects.toBeInstanceOf(
			RenderPending
		);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(2);
	});

	it("never answers another visitor with the first visitor's refusal", async () => {
		const site = fakeSite(undefined);
		stepper.advanceStepJob
			.mockResolvedValueOnce(refusedOutcome)
			.mockResolvedValueOnce(moreOutcome);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toBe(refusal);

		await expect(renderViaJob(site as never, other, () => '', later)).rejects.toBeInstanceOf(
			RenderPending
		);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(2);
	});

	it('answers the same error again within the cooldown when the job threw', async () => {
		const site = fakeSite(undefined);
		stepper.advanceStepJob.mockRejectedValueOnce(new Error('boom in the render'));
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toThrow(
			'boom in the render'
		);

		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toThrow(
			'boom in the render'
		);
		expect(stepper.advanceStepJob).toHaveBeenCalledTimes(1);
	});
});
