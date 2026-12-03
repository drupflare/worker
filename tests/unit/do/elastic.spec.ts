import { describe, expect, it } from 'vitest';
import {
	checkWriteTable,
	DEFAULT_CAP_MIB,
	DEFAULT_SPILL_ROWS,
	elasticConfig,
	refusalDecision,
	rerunPagedAfterRefusal,
	WriteTableUnsupported,
	type RefusalFacts
} from '../../../src/do/elastic';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { elasticTrigger } from '../../../src/do/stepper';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, string | number>) => vars as unknown as SiteEnv;
const MIB = 1_048_576;

// what WebAssembly.Module.imports reports; the pinned call arm imports no folio.slow_w
const pinnedImports = [
	{ module: 'folio', name: 'slow' },
	{ module: 'folio', name: 'stack_miss' }
];
const writingImports = [...pinnedImports, { module: 'folio', name: 'slow_w' }];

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

	it('reads the packed store with a six MiB pool unless it names one', () => {
		expect(elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'packed' }))?.store).toEqual(
			{ kind: 'packed', poolBytes: 6 * MIB }
		);
		expect(
			elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'packed:3' }))?.store
		).toEqual({ kind: 'packed', poolBytes: 3 * MIB });
		expect(
			elasticConfig(env({ ELASTIC_FRAMES: 512, ELASTIC_STORE: 'packed:x' }))
		).toBeUndefined();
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

describe('elasticConfig under KEEL_FRAMES_MODEL', () => {
	it('takes the frame count from the planner when no ELASTIC_FRAMES is set', () => {
		expect(elasticConfig(env({ KEEL_FRAMES_MODEL: 'ceiling180-charged' }))?.frames).toBe(1206);
		expect(elasticConfig(env({ KEEL_FRAMES_MODEL: 'doc128-charged' }))?.frames).toBe(278);
	});

	it('takes the smaller of the planner and ELASTIC_FRAMES', () => {
		const model = { KEEL_FRAMES_MODEL: 'ceiling180-charged' };
		expect(elasticConfig(env({ ...model, ELASTIC_FRAMES: '800' }))?.frames).toBe(800);
		expect(elasticConfig(env({ ...model, ELASTIC_FRAMES: '5000' }))?.frames).toBe(1206);
	});

	it('ignores an ELASTIC_FRAMES under the minimum when a model is set', () => {
		expect(
			elasticConfig(env({ KEEL_FRAMES_MODEL: 'ceiling180-charged', ELASTIC_FRAMES: '63' }))
				?.frames
		).toBe(1206);
	});

	it('treats an unknown model as unset', () => {
		expect(elasticConfig(env({ KEEL_FRAMES_MODEL: 'nope' }))).toBeUndefined();
		expect(
			elasticConfig(env({ KEEL_FRAMES_MODEL: 'nope', ELASTIC_FRAMES: '800' }))?.frames
		).toBe(800);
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

describe('checkWriteTable', () => {
	it('refuses a write table on a module that imports no folio.slow_w', () => {
		expect(() => checkWriteTable(pinnedImports, { writeTableBase: 4718592 })).toThrow(
			WriteTableUnsupported
		);
		expect(() => checkWriteTable(pinnedImports, { writeTableBase: 4718592 })).toThrow(
			/folio\.slow_w/
		);
	});

	it('refuses folio.slow_w imported from another module', () => {
		expect(() =>
			checkWriteTable([{ module: 'env', name: 'slow_w' }], { writeTableBase: 1 })
		).toThrow(WriteTableUnsupported);
	});

	it('accepts a write table when the module imports folio.slow_w', () => {
		expect(() => checkWriteTable(writingImports, { writeTableBase: 4718592 })).not.toThrow();
	});

	it('accepts a layout that names no write table', () => {
		expect(() => checkWriteTable(pinnedImports, {})).not.toThrow();
	});
});

describe('refusalDecision', () => {
	const good: RefusalFacts = {
		trigger: 'refusal',
		arm: true,
		config: true,
		alreadyPaged: false,
		rolledBack: true,
		effects: 'none'
	};

	it('re-runs a rolled-back render that left nothing outbound', () => {
		expect(refusalDecision(good)).toEqual({ retry: true });
	});

	it('names the class of every fact that refuses, in order', () => {
		const cases: [Partial<RefusalFacts>, string][] = [
			[{ trigger: 'off' }, 'trigger-off'],
			[{ trigger: 'always' }, 'trigger-off'],
			[{ arm: false }, 'no-paged-arm'],
			[{ config: false }, 'no-paged-config'],
			[{ alreadyPaged: true }, 'already-paged'],
			[{ rolledBack: false }, 'not-rolled-back'],
			[{ effects: 'some' }, 'effects-some'],
			[{ effects: 'unknown' }, 'effects-unknown']
		];
		for (const [patch, refused] of cases) {
			expect(refusalDecision({ ...good, ...patch })).toEqual({ retry: false, refused });
		}
	});
});

describe('rerunPagedAfterRefusal', () => {
	/** a site with only what the refusal path reads; a re-run would need a real object */
	const fakeSite = (crossings: Record<string, number>) => {
		let drops = 0;
		const site = {
			env: env({ ELASTIC_FRAMES: 64, ELASTIC_TRIGGER: 'refusal' }),
			elasticArm: {},
			seamOverride: undefined,
			effectBase: { boots: 0, counts: {} },
			bootCount: 0,
			crossings: { byName: crossings, total: 0 },
			dropInterpreter: () => drops++
		};
		return { site, drops: () => drops };
	};

	it('answers the original refusal and counts the class when a render sent something outbound', async () => {
		const { site, drops } = fakeSite({ cfwFetch: 1 });
		const refusal = new GrowthRefused(undefined, undefined, true);
		let ran = false;
		await expect(
			rerunPagedAfterRefusal(site as never, refusal, 'refusal', async () => {
				ran = true;
				return {};
			})
		).rejects.toBe(refusal);
		expect(ran).toBe(false);
		expect(drops()).toBe(0);
		expect(site.seamOverride).toBeUndefined();
		expect((site as { serveRetry?: unknown }).serveRetry).toEqual({
			retried: 0,
			failed: 0,
			refused: { 'effects-some': 1 }
		});
	});

	it('answers the refusal without counting it when the trigger is off', async () => {
		const { site } = fakeSite({});
		site.env = env({ ELASTIC_FRAMES: 64 });
		const refusal = new GrowthRefused(undefined, undefined, true);
		await expect(
			rerunPagedAfterRefusal(site as never, refusal, 'off', async () => ({}))
		).rejects.toBe(refusal);
		expect((site as { serveRetry?: unknown }).serveRetry).toEqual({
			retried: 0,
			failed: 0,
			refused: {}
		});
	});

	it('names a refusal whose writes were not rolled back', async () => {
		const { site } = fakeSite({});
		const refusal = new GrowthRefused(undefined, undefined, false);
		await expect(
			rerunPagedAfterRefusal(site as never, refusal, 'refusal', async () => ({}))
		).rejects.toBe(refusal);
		expect((site as { serveRetry?: { refused: object } }).serveRetry?.refused).toEqual({
			'not-rolled-back': 1
		});
	});
});
