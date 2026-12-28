import { describe, expect, it } from 'vitest';
import { continuationPolls } from '../../../src/do/continuation';
import { cpuLimitMs, cpuScaled, DEFAULT_CPU_LIMIT_MS } from '../../../src/do/cpu-limit';
import { chainPolls, chainSpanPolls } from '../../../src/do/keel-switch';
import { maxSlicePolls, sliceDecodes } from '../../../src/do/slice-budget';
import { stepBudgetMs } from '../../../src/do/stepper';
import type { SiteEnv } from '../../../src/env';

const withEnv = (vars: Record<string, string>) => vars as unknown as SiteEnv;

describe('CPU_LIMIT_MS', () => {
	it('defaults to the platform 30 s and ignores a value that is not positive', () => {
		expect(DEFAULT_CPU_LIMIT_MS).toBe(30_000);
		expect(cpuLimitMs(undefined)).toBe(30_000);
		expect(cpuLimitMs(withEnv({ CPU_LIMIT_MS: 'abc' }))).toBe(30_000);
		expect(cpuLimitMs(withEnv({ CPU_LIMIT_MS: '0' }))).toBe(30_000);
	});

	it('leaves every CPU-sized default at its 30 s value', () => {
		expect(cpuScaled(undefined, 1234)).toBe(1234);
		expect(stepBudgetMs(undefined)).toBe(20_000);
		expect(maxSlicePolls(undefined)).toBe(600_000);
		expect(sliceDecodes(undefined)).toBe(6_000);
		expect(chainPolls(undefined)).toBe(800_000);
		expect(chainSpanPolls(undefined)).toBe(1_600_000);
		expect(continuationPolls(undefined, stepBudgetMs(undefined))).toBe(9_250_000);
	});

	it('scales the chain totals and leaves every single slice inside the storage timeout', () => {
		const env = withEnv({ CPU_LIMIT_MS: '300000' });
		expect(stepBudgetMs(env)).toBe(20_000);
		expect(maxSlicePolls(env)).toBe(600_000);
		expect(sliceDecodes(env)).toBe(6_000);
		expect(chainPolls(env)).toBe(8_000_000);
		expect(chainSpanPolls(env)).toBe(16_000_000);
		expect(continuationPolls(env, stepBudgetMs(env))).toBe(9_250_000);
	});

	it('keeps an explicitly set budget over the scaled one', () => {
		const env = withEnv({
			CPU_LIMIT_MS: '300000',
			STEP_BUDGET_MS: '20000',
			KEEL_MAX_SLICE_POLLS: '600000',
			KEEL_CHAIN_POLLS: '800000'
		});
		expect(stepBudgetMs(env)).toBe(20_000);
		expect(maxSlicePolls(env)).toBe(600_000);
		expect(chainPolls(env)).toBe(800_000);
		expect(chainSpanPolls(env)).toBe(16_000_000);
	});
});
