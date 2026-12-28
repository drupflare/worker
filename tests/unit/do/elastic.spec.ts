import { describe, expect, it } from 'vitest';
import {
	checkWriteTable,
	DEFAULT_CAP_MIB,
	DEFAULT_RERUN_COOLDOWN_MS,
	DEFAULT_SPILL_ROWS,
	elasticConfig,
	pagedArenaBytes,
	pinnedLayout,
	readRerunMarks,
	refusalDecision,
	rerunCooldownMs,
	rerunGuardOn,
	rerunPagedAfterRefusal,
	settleRerunMarks,
	WriteTableUnsupported,
	type RefusalFacts
} from '../../../src/do/elastic';
import { GrowthRefused } from '../../../src/do/growth/cap';
import { RERUN_MARKS_KEY } from '../../../src/do/keys';
import { heapNow, isolateNow, oversized } from '../../../src/do/recycle';
import { elasticTrigger, writeAttemptMarker } from '../../../src/do/stepper';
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
			[{ sliceRunning: true }, 'slice-running'],
			[{ jobOpen: true }, 'job-open'],
			[{ killedBefore: true }, 'killed-before'],
			[{ rolledBack: false }, 'not-rolled-back'],
			[{ effects: 'some' }, 'effects-some'],
			[{ effects: 'unknown' }, 'effects-unknown']
		];
		for (const [patch, refused] of cases) {
			expect(refusalDecision({ ...good, ...patch })).toEqual({ retry: false, refused });
		}
	});
});

describe('the memory guard on a paged session', () => {
	const mib = 1024 * 1024;

	it('counts the bytes the session holds, not the logical size its views span', () => {
		const host = {
			env: {},
			php: { binary: {} },
			bootLinear: 64 * mib,
			mountInfo: undefined,
			heapBytes: () => ({ byteLength: 130 * mib }),
			seamOverride: { elastic: { held: () => 72 * mib } } as unknown,
			heapNow: (): number => heapNow(host as never),
			isolateNow: (): number => isolateNow(host as never)
		};
		expect(heapNow(host as never)).toBe(72 * mib);
		expect(oversized(host as never)).toBe(false);
		// a flat heap of that size is over both ceilings
		host.seamOverride = undefined;
		expect(oversized(host as never)).toBe(true);
	});
});

describe('pinnedLayout', () => {
	const layout = {
		tableBase: 68 * 65_536,
		identity: [
			[0, 72],
			[179, 196]
		] as [number, number][],
		heapStart: 196,
		frameRuns: [
			[72, 179],
			[196, Infinity]
		] as [number, number][]
	};

	it('uses everything under the pin directly and puts the frames above it', () => {
		const pinned = pinnedLayout(layout, 96);
		expect(pinned.identity).toEqual([[0, 1536]]);
		expect(pinned.frameRuns).toEqual([[1536, Infinity]]);
	});

	it('leaves the layout alone when no pin is set or it stops short of the heap', () => {
		expect(pinnedLayout(layout, 0)).toBe(layout);
		expect(pinnedLayout(layout, Number.NaN)).toBe(layout);
		expect(pinnedLayout(layout, 12)).toBe(layout);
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

	it('judges effects unknown with no base, and reaches the paged start when the run is untouched', async () => {
		const unknown = fakeSite({});
		(unknown.site as { effectBase?: unknown }).effectBase = undefined;
		const refusal = new GrowthRefused(undefined, undefined, true);
		await expect(
			rerunPagedAfterRefusal(unknown.site as never, refusal, 'refusal', async () => ({}))
		).rejects.toBe(refusal);
		expect((unknown.site as { serveRetry?: { refused: object } }).serveRetry?.refused).toEqual({
			'effects-unknown': 1
		});

		const fresh = fakeSite({});
		(fresh.site as { effectBase?: unknown }).effectBase = undefined;
		await expect(
			rerunPagedAfterRefusal(
				fresh.site as never,
				refusal,
				'refusal',
				async () => ({}),
				undefined,
				true
			)
		).rejects.not.toBe(refusal);
		expect(
			(fresh.site as { serveRetry?: { retried: number; refused: object } }).serveRetry
		).toMatchObject({
			retried: 1,
			refused: {}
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

describe('the rerun marks', () => {
	it('reads nothing, garbage and a mark with the wrong shapes as empty', () => {
		expect(readRerunMarks(null)).toEqual({ blocked: {} });
		expect(readRerunMarks('not json')).toEqual({ blocked: {} });
		expect(readRerunMarks('{"inflight":{"path":1,"at":"x"},"blocked":{"/a":"soon"}}')).toEqual({
			blocked: {}
		});
	});

	it('keeps a well-formed in-flight mark and the finite block times', () => {
		const raw = JSON.stringify({ inflight: { path: '/admin', at: 5 }, blocked: { '/a': 9 } });
		expect(readRerunMarks(raw)).toEqual({
			inflight: { path: '/admin', at: 5 },
			blocked: { '/a': 9 }
		});
	});

	it('blocks the path of an in-flight mark no live rerun owns, for the cooldown', () => {
		const marks = { inflight: { path: '/admin/modules', at: 10 }, blocked: {} };
		const out = settleRerunMarks(marks, 1_000, 600_000, false);
		expect(out.killed).toBe('/admin/modules');
		expect(out.marks).toEqual({ blocked: { '/admin/modules': 601_000 } });
	});

	it('leaves an in-flight mark alone while this isolate holds the rerun', () => {
		const marks = { inflight: { path: '/admin/modules', at: 10 }, blocked: {} };
		const out = settleRerunMarks(marks, 1_000, 600_000, true);
		expect(out.killed).toBeUndefined();
		expect(out.marks).toEqual(marks);
	});

	it('drops a block whose time has passed, and keeps one that has not', () => {
		const out = settleRerunMarks({ blocked: { '/old': 999, '/new': 1_001 } }, 1_000, 5, false);
		expect(out.marks.blocked).toEqual({ '/new': 1_001 });
	});

	it('keeps the 16 blocks that end last', () => {
		const blocked: Record<string, number> = {};
		for (let i = 0; i < 20; i++) blocked[`/p${i}`] = 2_000 + i;
		const kept = Object.keys(settleRerunMarks({ blocked }, 1_000, 5, false).marks.blocked);
		expect(kept).toHaveLength(16);
		expect(kept).not.toContain('/p0');
		expect(kept).toContain('/p19');
	});

	it('is off unless KEEL_RERUN_GUARD is 1, and reads the cooldown with a default', () => {
		expect(rerunGuardOn(undefined)).toBe(false);
		expect(rerunGuardOn(env({ KEEL_RERUN_GUARD: '0' }))).toBe(false);
		expect(rerunGuardOn(env({ KEEL_RERUN_GUARD: '1' }))).toBe(true);
		expect(rerunCooldownMs(undefined)).toBe(DEFAULT_RERUN_COOLDOWN_MS);
		expect(rerunCooldownMs(env({ KEEL_RERUN_COOLDOWN_MS: 'soon' }))).toBe(
			DEFAULT_RERUN_COOLDOWN_MS
		);
		expect(rerunCooldownMs(env({ KEEL_RERUN_COOLDOWN_MS: 0 }))).toBe(0);
		expect(rerunCooldownMs(env({ KEEL_RERUN_COOLDOWN_MS: 1500 }))).toBe(1500);
	});
});

describe('rerunPagedAfterRefusal guards', () => {
	/** a site with a meta store, a clock and a lease slot; a rerun that got past the guards would need a real object */
	const guardedSite = (vars: Record<string, string> = {}) => {
		const meta = new Map<string, string>();
		let syncs = 0;
		const site = {
			env: env({
				ELASTIC_FRAMES: 64,
				ELASTIC_TRIGGER: 'refusal',
				KEEL_RERUN_GUARD: '1',
				...vars
			}),
			elasticArm: {},
			seamOverride: undefined,
			effectBase: { boots: 0, counts: {} },
			bootCount: 0,
			crossings: { byName: {}, total: 0 },
			dropInterpreter: () => undefined,
			nowMs: () => 1_000_000,
			metaGet: (k: string, fallback: string | null = null) => meta.get(k) ?? fallback,
			metaSet: (k: string, v: unknown) => void meta.set(k, String(v)),
			storage: { sync: async () => void syncs++ },
			sliceLease: undefined as { id: number; since: number; bound: boolean } | undefined,
			rerunLive: undefined as boolean | undefined
		};
		return { site, meta, syncs: () => syncs };
	};
	const refusal = () => new GrowthRefused(undefined, undefined, true);
	const tally = (site: object) =>
		(site as { serveRetry?: { refused: Record<string, number>; killed?: number } }).serveRetry!;

	it('does not start a rerun while a stepped-job slice holds the interpreter', async () => {
		const { site } = guardedSite();
		site.sliceLease = { id: 1, since: Date.now(), bound: true };
		const r = refusal();
		let ran = false;
		await expect(
			rerunPagedAfterRefusal(site as never, r, 'refusal', async () => (ran = true), '/admin')
		).rejects.toBe(r);
		expect(ran).toBe(false);
		expect(tally(site).refused).toEqual({ 'slice-running': 1 });
	});

	it('does not start a rerun while a stepped job is cut and waiting for its next slice', async () => {
		const { site } = guardedSite();
		(site as { contOpen?: boolean }).contOpen = true;
		const r = refusal();
		let ran = false;
		await expect(
			rerunPagedAfterRefusal(site as never, r, 'refusal', async () => (ran = true), '/admin')
		).rejects.toBe(r);
		expect(ran).toBe(false);
		expect(tally(site).refused).toEqual({ 'job-open': 1 });
	});

	it('refuses the lease case with the guard off too', async () => {
		const { site } = guardedSite({ KEEL_RERUN_GUARD: '0' });
		site.sliceLease = { id: 1, since: Date.now(), bound: true };
		await expect(
			rerunPagedAfterRefusal(site as never, refusal(), 'refusal', async () => ({}))
		).rejects.toBeInstanceOf(GrowthRefused);
		expect(tally(site).refused).toEqual({ 'slice-running': 1 });
	});

	it('answers a path at once when the last rerun of it left a mark no live rerun owns', async () => {
		const { site, meta } = guardedSite();
		meta.set(
			RERUN_MARKS_KEY,
			JSON.stringify({ inflight: { path: '/admin/modules', at: 5 }, blocked: {} })
		);
		const r = refusal();
		let ran = false;
		await expect(
			rerunPagedAfterRefusal(
				site as never,
				r,
				'refusal',
				async () => (ran = true),
				'/admin/modules'
			)
		).rejects.toBe(r);
		expect(ran).toBe(false);
		expect(tally(site).killed).toBe(1);
		expect(tally(site).refused).toEqual({ 'killed-before': 1 });
		expect(readRerunMarks(meta.get(RERUN_MARKS_KEY) ?? null)).toEqual({
			blocked: { '/admin/modules': 1_000_000 + DEFAULT_RERUN_COOLDOWN_MS }
		});
		expect(site.rerunLive).toBeUndefined();
	});

	it('keeps refusing the blocked path on the next refusal without counting a second kill', async () => {
		const { site, meta } = guardedSite();
		meta.set(RERUN_MARKS_KEY, JSON.stringify({ blocked: { '/admin': 1_000_001 } }));
		for (let i = 0; i < 2; i++) {
			await expect(
				rerunPagedAfterRefusal(
					site as never,
					refusal(),
					'refusal',
					async () => ({}),
					'/admin'
				)
			).rejects.toBeInstanceOf(GrowthRefused);
		}
		expect(tally(site).refused).toEqual({ 'killed-before': 2 });
		expect(tally(site).killed).toBeUndefined();
	});

	it('ignores the marks without the guard, and for a call that names no path', async () => {
		const off = guardedSite({ KEEL_RERUN_GUARD: '0' });
		off.meta.set(RERUN_MARKS_KEY, JSON.stringify({ blocked: { '/admin': 1_000_001 } }));
		await expect(
			rerunPagedAfterRefusal(
				off.site as never,
				refusal(),
				'refusal',
				async () => ({}),
				'/admin'
			)
		).rejects.not.toBeInstanceOf(GrowthRefused);
		const unnamed = guardedSite();
		unnamed.meta.set(RERUN_MARKS_KEY, JSON.stringify({ blocked: { '/admin': 1_000_001 } }));
		await expect(
			rerunPagedAfterRefusal(unnamed.site as never, refusal(), 'refusal', async () => ({}))
		).rejects.not.toBeInstanceOf(GrowthRefused);
	});

	it('refuses a second call while this isolate holds a rerun', async () => {
		const { site } = guardedSite();
		site.rerunLive = true;
		await expect(
			rerunPagedAfterRefusal(site as never, refusal(), 'refusal', async () => ({}), '/x')
		).rejects.toBeInstanceOf(GrowthRefused);
		expect(tally(site).refused).toEqual({ 'already-paged': 1 });
	});
});

describe('pagedArenaBytes', () => {
	it('is 80 MiB unset', () => {
		expect(pagedArenaBytes(undefined)).toBe(80 * MIB);
		expect(pagedArenaBytes(env({}))).toBe(80 * MIB);
	});

	it('takes whole MiB from 16 to 104', () => {
		expect(pagedArenaBytes(env({ KEEL_PAGED_ARENA_MIB: 16 }))).toBe(16 * MIB);
		expect(pagedArenaBytes(env({ KEEL_PAGED_ARENA_MIB: '96' }))).toBe(96 * MIB);
		expect(pagedArenaBytes(env({ KEEL_PAGED_ARENA_MIB: 104 }))).toBe(104 * MIB);
	});

	it('falls back to 80 MiB outside the range or when it is not a number', () => {
		for (const bad of [15, 105, 0, -4, 'big', NaN]) {
			expect(pagedArenaBytes(env({ KEEL_PAGED_ARENA_MIB: bad }))).toBe(80 * MIB);
		}
	});
});

describe('writeAttemptMarker', () => {
	/** a site whose sync resolves only when the test says so */
	const markerSite = () => {
		const meta = new Map<string, string>();
		let release: () => void = () => undefined;
		const site = {
			metaSet: (k: string, v: string) => void meta.set(k, v),
			noteError: () => undefined,
			isolateNow: () => 0,
			heapNow: () => 0,
			ctx: { waitUntil: () => undefined },
			storage: { sync: () => new Promise<void>((resolve) => (release = resolve)) }
		};
		return { site, meta, release: () => release() };
	};
	const attempt = { k: 1, polls: 10, lost: 0 };
	const settled = async (p: Promise<void>): Promise<boolean> => {
		let done = false;
		void p.then(() => (done = true));
		await new Promise((resolve) => setTimeout(resolve, 5));
		return done;
	};

	it('holds the run marker until its commit lands, so PHP starts with no lock open', async () => {
		const { site, meta, release } = markerSite();
		const p = writeAttemptMarker(site as never, { plan: [], next: 0 } as never, attempt, 'run');
		expect(meta.size).toBe(1);
		expect(await settled(p)).toBe(false);
		release();
		expect(await settled(p)).toBe(true);
	});

	it('does not hold the boot marker or a run marker that carries counters', async () => {
		for (const [phase, notes] of [
			['boot', undefined],
			['run', { evicted: 1024 }]
		] as const) {
			const { site } = markerSite();
			const p = writeAttemptMarker(
				site as never,
				{ plan: [], next: 0 } as never,
				attempt,
				phase,
				notes
			);
			expect(await settled(p)).toBe(true);
		}
	});
});
