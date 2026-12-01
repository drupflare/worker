import { describe, expect, it } from 'vitest';
import { DEFAULT_CAP_MIB, DEFAULT_SPILL_ROWS, elasticConfig } from '../../../src/do/elastic';
import { elasticTrigger } from '../../../src/do/stepper';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, string | number>) => vars as unknown as SiteEnv;
const MIB = 1_048_576;

describe('elasticConfig', () => {
	it('is off without a frame count', () => {
		expect(elasticConfig(undefined)).toBeUndefined();
		expect(elasticConfig(env({}))).toBeUndefined();
	});

	it('is off for a count under 64, which thrashed 59x on the same render', () => {
		expect(elasticConfig(env({ ELASTIC_FRAMES: 63 }))).toBeUndefined();
		expect(elasticConfig(env({ ELASTIC_FRAMES: 0 }))).toBeUndefined();
		expect(elasticConfig(env({ ELASTIC_FRAMES: 'many' }))).toBeUndefined();
		expect(elasticConfig(env({ ELASTIC_FRAMES: 64.5 }))).toBeUndefined();
	});

	it('defaults to the tiered store with an 8 MiB pool and the measured caps', () => {
		expect(elasticConfig(env({ ELASTIC_FRAMES: '1390' }))).toEqual({
			frames: 1390,
			store: { kind: 'tiered', poolBytes: 8 * MIB },
			capBytes: DEFAULT_CAP_MIB * MIB,
			spillRows: DEFAULT_SPILL_ROWS
		});
	});

	it('reads the store, the cap and the row budget', () => {
		const out = elasticConfig(
			env({
				ELASTIC_FRAMES: 512,
				ELASTIC_STORE: 'tiered:2',
				ELASTIC_CAP_MIB: 256,
				ELASTIC_SPILL_ROWS: 1000
			})
		);
		expect(out).toMatchObject({
			store: { kind: 'tiered', poolBytes: 2 * MIB },
			capBytes: 256 * MIB,
			spillRows: 1000
		});
		expect(
			elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'derived' }))?.store
		).toEqual({
			kind: 'derived'
		});
	});

	it('is off for an arm or a store it does not know', () => {
		expect(elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_ARM: 'inline' }))).toBeUndefined();
		expect(elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'raw' }))).toBeUndefined();
		expect(
			elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'tiered:x' }))
		).toBeUndefined();
		expect(
			elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'derived:4' }))
		).toBeUndefined();
		expect(elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_ARM: 'call' }))).toBeDefined();
	});
});

describe('elasticTrigger', () => {
	it('is off unless refusal or always is named', () => {
		expect(elasticTrigger(undefined)).toBe('off');
		expect(elasticTrigger(env({ ELASTIC_TRIGGER: '1' }))).toBe('off');
		expect(elasticTrigger(env({ ELASTIC_TRIGGER: 'refusal' }))).toBe('refusal');
		expect(elasticTrigger(env({ ELASTIC_TRIGGER: ' always ' }))).toBe('always');
	});
});
