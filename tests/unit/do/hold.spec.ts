import { describe, expect, it } from 'vitest';
import { holdBudgetMs, holdWhile, resendable } from '../../../src/do/hold';

describe('resendable', () => {
	it('sends a buffered body again whether or not it was read', async () => {
		const request = new Request('https://do.local/', { method: 'POST', body: 'a' });
		expect(resendable(true, request)).toBe(true);
		await request.text();
		expect(resendable(true, request)).toBe(true);
	});

	it('sends a streamed body again only while PHP has not read it', async () => {
		const request = new Request('https://do.local/', { method: 'POST', body: 'a' });
		expect(resendable(false, request)).toBe(true);
		await request.text();
		expect(resendable(false, request)).toBe(false);
	});
});

describe('holdBudgetMs', () => {
	it('holds 8 s, under the 10 s a client gives up at, unless REBUILD_HOLD_MS sets it', () => {
		expect(holdBudgetMs({})).toBe(8_000);
		expect(holdBudgetMs(undefined)).toBe(8_000);
		expect(holdBudgetMs({ REBUILD_HOLD_MS: '120' })).toBe(120);
		expect(holdBudgetMs({ REBUILD_HOLD_MS: 0 })).toBe(0);
		expect(holdBudgetMs({ REBUILD_HOLD_MS: '-1' })).toBe(8_000);
		expect(holdBudgetMs({ REBUILD_HOLD_MS: 'soon' })).toBe(8_000);
	});
});

describe('holdWhile', () => {
	it('returns at once when the work is already done', async () => {
		expect(await holdWhile(() => false, 10_000)).toBe(true);
	});

	it('returns as soon as the work ends, before the budget', async () => {
		let polls = 3;
		expect(await holdWhile(() => polls-- > 0, 10_000)).toBe(true);
	});

	it('gives up when the budget ends while the work still runs', async () => {
		expect(await holdWhile(() => true, 0)).toBe(false);
		expect(await holdWhile(() => true, 300)).toBe(false);
	});
});
