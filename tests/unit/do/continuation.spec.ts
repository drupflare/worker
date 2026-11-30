import { describe, expect, it } from 'vitest';
import {
	continuationEnabled,
	continuationPolls,
	continuationStore,
	halvedPolls,
	identityMismatch,
	LOCAL_POLLS_PER_SECOND,
	MAX_POLLS,
	MIN_POLLS,
	POLLS_SAFETY
} from '../../../src/do/continuation';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, unknown>) => vars as unknown as SiteEnv;

describe('the continuation levers', () => {
	it('is on unless CONTINUATION is 0', () => {
		expect(continuationEnabled(undefined)).toBe(true);
		expect(continuationEnabled(env({}))).toBe(true);
		expect(continuationEnabled(env({ CONTINUATION: '1' }))).toBe(true);
		expect(continuationEnabled(env({ CONTINUATION: '0' }))).toBe(false);
	});

	it('derives the poll budget from the step budget at the local rate over the safety factor', () => {
		expect(continuationPolls(undefined, 20_000)).toBe(
			Math.floor((20 * LOCAL_POLLS_PER_SECOND) / POLLS_SAFETY)
		);
		expect(continuationPolls(undefined, 20_000)).toBe(9_250_000);
		expect(continuationPolls(undefined, 10_000)).toBe(4_625_000);
	});

	it('never derives a budget under the floor, whatever the step budget is', () => {
		expect(continuationPolls(undefined, 0.01)).toBe(MIN_POLLS);
		expect(continuationPolls(undefined, 100)).toBe(MIN_POLLS);
		expect(continuationPolls(env({ CONTINUATION_POLLS: '1500' }), 0.01)).toBe(1500);
	});

	it('takes CONTINUATION_POLLS when it is a number of at least one, and clamps it', () => {
		expect(continuationPolls(env({ CONTINUATION_POLLS: '1500' }), 20_000)).toBe(1500);
		expect(continuationPolls(env({ CONTINUATION_POLLS: 2500.9 }), 20_000)).toBe(2500);
		expect(continuationPolls(env({ CONTINUATION_POLLS: 99_999_999_999 }), 20_000)).toBe(
			MAX_POLLS
		);
		for (const bad of ['0', '-5', 'soon', '']) {
			expect(continuationPolls(env({ CONTINUATION_POLLS: bad }), 20_000)).toBe(9_250_000);
		}
	});

	it('writes the derived store unless CONTINUATION_STORE is plain', () => {
		expect(continuationStore(undefined)).toBe('derived');
		expect(continuationStore(env({ CONTINUATION_STORE: 'plain' }))).toBe('plain');
		expect(continuationStore(env({ CONTINUATION_STORE: 'other' }))).toBe('derived');
	});
});

describe('a slice that died', () => {
	it('halves the budget, and never below the floor or the configured value', () => {
		expect(halvedPolls(9_250_000)).toBe(4_625_000);
		expect(halvedPolls(1_500_000)).toBe(MIN_POLLS);
		expect(halvedPolls(MIN_POLLS)).toBe(MIN_POLLS);
		expect(halvedPolls(8000)).toBe(8000);
	});
});

describe('the identity a checkpoint is valid under', () => {
	const held = { binary: 'a:1024', driver: 'd1', pack: 'p1' };

	it('agrees with itself', () => {
		expect(identityMismatch(held, { ...held })).toBeUndefined();
	});

	it('names the first field that moved', () => {
		expect(identityMismatch(held, { ...held, binary: 'b:1024' })).toContain('binary');
		expect(identityMismatch(held, { ...held, driver: 'd2' })).toContain('driver');
		expect(identityMismatch(held, { ...held, pack: 'p2' })).toContain('pack');
	});
});
