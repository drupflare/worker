import { describe, expect, it, vi } from 'vitest';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { RENDER_JOB_KEY, STEP_JOB_KEY } from '../../../src/do/keys';

const stepper = vi.hoisted(() => ({
	advanceStepJob: vi.fn(),
	abandonStepJob: vi.fn(),
	clearStepJob: vi.fn()
}));
vi.mock('../../../src/do/stepper', async (original) => ({
	...(await original<typeof import('../../../src/do/stepper')>()),
	...stepper
}));

const { RenderPending, renderJobStats, renderViaJob } = await import('../../../src/do/render-job');

const NOW = 1_000_000;

/** a site with the slot and owner records the render job reads, and nothing else */
function fakeSite(slot: { name: string; startedAt: number } | undefined, owner?: string) {
	const meta = new Map<string, string>();
	if (slot) meta.set(STEP_JOB_KEY, JSON.stringify(slot));
	if (owner !== undefined)
		meta.set(RENDER_JOB_KEY, JSON.stringify({ key: owner, startedAt: NOW }));
	const sealed = new Map<string, string>([['render-key', 'secret']]);
	return {
		meta,
		nowMs: () => NOW,
		metaGet: (k: string) => meta.get(k) ?? null,
		metaSet: (k: string, v: string) => void meta.set(k, v),
		secretStore: () => ({
			sealed: { get: (k: string) => sealed.get(k), put: () => undefined }
		}),
		sql: { exec: () => ({ toArray: () => [] }) }
	};
}

const visitor = { path: '/', origin: 'https://site.test', request: { method: 'GET' } };
const refusal = new GrowthRefused(undefined, new Error('refused'), true, true);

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

describe('renderViaJob when the job throws', () => {
	it('records the thrown message as the abandon detail, not only the reason', async () => {
		stepper.advanceStepJob.mockRejectedValueOnce(new Error('boom in the render'));
		const site = fakeSite(undefined);
		await expect(renderViaJob(site as never, visitor, () => '', refusal)).rejects.toThrow(
			'boom in the render'
		);
		expect(stepper.abandonStepJob).toHaveBeenCalledWith(site, 'render-job-threw');
		expect(renderJobStats().lastDetail).toBe('boom in the render');
	});
});
