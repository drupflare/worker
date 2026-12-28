import { beforeEach, describe, expect, it } from 'vitest';
import {
	ARENA_DECLARED_PAGES,
	ArenaBusy,
	acquireArena,
	acquireArenaWithin,
	arenaBusyResponse,
	arenaBytesOf,
	arenaCrossing,
	arenaDeniedCount,
	arenaMibOf,
	arenaOwnerHash,
	arenaWatermarkMibOf,
	initialBytesOf,
	logicalPeaksOf,
	memoryCreates,
	mibTable,
	newMemory,
	noteGrant,
	ownerHash,
	recordLogicalPeak,
	releaseArena,
	resetArenaForTest,
	watermarkBytesOf,
	type ArenaGrant
} from '../../../src/do/arena';
import { capInForce, growthCapBytes } from '../../../src/do/growth/cap';
import { WeightTable, pickArenaMib, type WeightSql } from '../../../src/do/growth/weights';
import { INTERPRETER_MEMORY } from '../../../src/do/isolate';
import { dropIfIdle } from '../../../src/do/recycle';
import type { SiteEnv } from '../../../src/env';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject } from '../../helpers/serve-do';

const MIB = 1_048_576;
const ledger = { jsSideBytes: 0 };
const env = (vars: Record<string, string | number>) => vars as unknown as SiteEnv;

describe('ARENA_MIB and its companions', () => {
	it('is off when unset or empty', () => {
		expect(arenaBytesOf(env({}))).toBeUndefined();
		expect(arenaBytesOf(env({ ARENA_MIB: '' }))).toBeUndefined();
		expect(arenaMibOf(env({}))).toBeNull();
	});

	it('reads a whole MiB between 64 and 104', () => {
		expect(arenaBytesOf(env({ ARENA_MIB: '80' }))).toBe(80 * MIB);
		expect(arenaBytesOf(env({ ARENA_MIB: 104 }))).toBe(104 * MIB);
		expect(arenaMibOf(env({ ARENA_MIB: '80' }))).toBe(80);
	});

	it('refuses an arena value outside the range or not a whole MiB', () => {
		for (const bad of ['63', '105', '80.5', 'abc']) {
			expect(() => arenaBytesOf(env({ ARENA_MIB: bad }))).toThrow(RangeError);
			expect(arenaMibOf(env({ ARENA_MIB: bad }))).toBeNull();
		}
	});

	it('starts at 64 MiB and at most the arena, and watermarks at the arena less ten', () => {
		expect(initialBytesOf(env({}), 80 * MIB)).toBe(64 * MIB);
		expect(initialBytesOf(env({ ARENA_INITIAL_MIB: '72' }), 80 * MIB)).toBe(72 * MIB);
		expect(() => initialBytesOf(env({ ARENA_INITIAL_MIB: '96' }), 80 * MIB)).toThrow(
			RangeError
		);
		expect(watermarkBytesOf(env({}), 80 * MIB)).toBe(70 * MIB);
		expect(watermarkBytesOf(env({ ARENA_WATERMARK_MIB: '75' }), 80 * MIB)).toBe(75 * MIB);
		expect(arenaWatermarkMibOf(env({ ARENA_MIB: '80' }))).toBe(70);
	});

	it('declares the pages the tuned import expects', () => {
		expect(ARENA_DECLARED_PAGES).toBe(INTERPRETER_MEMORY.initial);
	});
});

describe('the arena memory', () => {
	beforeEach(() => resetArenaForTest());

	const options = (initial = 64 * MIB, watermark = 70 * MIB) => ({
		initialBytes: initial,
		watermarkBytes: watermark,
		route: () => 'r',
		onCross: () => undefined
	});

	const granted = (grant: ArenaGrant) => {
		if (!('memory' in grant)) throw new Error('the arena was denied');
		return grant.memory;
	};

	it('is declared at its start size and grows on demand', () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options()));
		expect(memory.buffer.byteLength).toBe(64 * MIB);
		expect(memoryCreates()).toBe(1);
	});

	it('does not count a failed memory allocation', () => {
		expect(() => newMemory({ initial: 2, maximum: 1 })).toThrow();
		expect(memoryCreates()).toBe(0);
	});

	it('keeps a sentinel and reports a denial when a second object asks while the first holds it', () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options()));
		new Uint8Array(memory.buffer)[1024] = 0x5a;

		const second = acquireArena(80 * MIB, 'object-b', options());
		expect('denied' in second).toBe(true);
		expect(arenaDeniedCount()).toBe(1);
		expect(new Uint8Array(memory.buffer)[1024]).toBe(0x5a);
		expect(arenaOwnerHash()).toBe(ownerHash('object-a'));
	});

	it('lets a denied object take the arena from an idle holder through the holder drop', () => {
		const memory = granted(
			acquireArena(80 * MIB, 'object-a', { ...options(), drop: () => releaseArena(memory) })
		);
		expect(granted(acquireArena(80 * MIB, 'object-b', options()))).toBe(memory);
		expect(arenaOwnerHash()).toBe(ownerHash('object-b'));
		expect(arenaDeniedCount()).toBe(0);
	});

	it('drops for another object only when no request, alarm or parked run is using it', () => {
		let drops = 0;
		const host = { dropInterpreter: () => void drops++ };
		for (const busy of [{ inflight: 1 }, { alarmDepth: 1 }, { parkDepth: 1 }])
			dropIfIdle({ ...host, ...busy });
		expect(drops).toBe(0);
		dropIfIdle({ ...host, inflight: 0, alarmDepth: 0, parkDepth: 0 });
		expect(drops).toBe(1);
	});

	it('keeps the denial when the holder is busy and its drop releases nothing', () => {
		granted(acquireArena(80 * MIB, 'object-a', { ...options(), drop: () => undefined }));
		expect('denied' in acquireArena(80 * MIB, 'object-b', options())).toBe(true);
		expect(arenaDeniedCount()).toBe(1);
	});

	it('waits for a release within the bound, and counts one refusal when the bound passes', async () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options()));
		setTimeout(() => releaseArena(memory), 30);
		expect('memory' in (await acquireArenaWithin(80 * MIB, 'object-b', options(), 2_000))).toBe(
			true
		);
		expect(arenaDeniedCount()).toBe(0);
		expect('denied' in (await acquireArenaWithin(80 * MIB, 'object-c', options(), 40))).toBe(
			true
		);
		expect(arenaDeniedCount()).toBe(1);
	});

	it('names a refused boot ArenaBusy and answers it as a 503 with retry-after', () => {
		expect(new ArenaBusy().name).toBe('ArenaBusy');
		const res = arenaBusyResponse();
		expect(res.status).toBe(503);
		expect(res.headers.get('retry-after')).toBe('2');
	});

	it('reports the owner as a hash, never the raw id', () => {
		granted(acquireArena(80 * MIB, 'object-a', options()));
		expect(arenaOwnerHash()).toMatch(/^[0-9a-f]{8}$/);
		expect(arenaOwnerHash()).not.toContain('object-a');
		expect(ownerHash('object-a')).not.toBe(ownerHash('object-b'));
	});

	it('is granted to the next object only after the owner releases it, then zeroed', () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options()));
		new Uint8Array(memory.buffer).fill(9);
		expect('denied' in acquireArena(80 * MIB, 'object-b', options())).toBe(true);

		releaseArena(memory);
		expect(arenaOwnerHash()).toBeNull();
		const next = granted(acquireArena(80 * MIB, 'object-b', options()));
		expect(next).toBe(memory);
		expect(new Uint8Array(next.buffer).every((b) => b === 0)).toBe(true);
		expect(memoryCreates()).toBe(1);
	});

	it('ignores a release of a memory that is not the arena', () => {
		granted(acquireArena(80 * MIB, 'object-a', options()));
		releaseArena(new WebAssembly.Memory({ initial: 1, maximum: 2 }));
		expect(arenaOwnerHash()).toBe(ownerHash('object-a'));
	});

	it('lets its owner boot again on the same arena', () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options()));
		expect(granted(acquireArena(80 * MIB, 'object-a', options()))).toBe(memory);
		expect(arenaDeniedCount()).toBe(0);
	});

	it('refuses a second memory while the arena is held, unless a denied boot asks for one beside it', () => {
		granted(acquireArena(80 * MIB, 'object-a', options()));
		expect(() => newMemory({ initial: 1024, maximum: 65_536 })).toThrow(
			/second interpreter memory/
		);
		expect(() => newMemory({ initial: 1024, maximum: 65_536 }, true)).not.toThrow();
		expect(memoryCreates()).toBe(2);
	});

	it('denies an arena of another size while the first one is held', () => {
		granted(acquireArena(80 * MIB, 'object-a', options()));
		expect('denied' in acquireArena(96 * MIB, 'object-a', options())).toBe(true);
	});

	it('caps growth at the arena the object holds, and at the derived cap when it holds none', () => {
		expect(growthCapBytes(env({}), ledger, 80 * MIB)).toBe(80 * MIB);
		expect(growthCapBytes(env({ ARENA_MIB: '80' }), { jsSideBytes: 40 * MIB })).not.toBe(
			80 * MIB
		);
	});

	it('lets an explicit cap lower the arena cap but never raise it', () => {
		expect(growthCapBytes(env({ GROWTH_CAP_BYTES: 70 * MIB }), ledger, 80 * MIB)).toBe(
			70 * MIB
		);
		expect(growthCapBytes(env({ GROWTH_CAP_BYTES: 90 * MIB }), ledger, 80 * MIB)).toBe(
			80 * MIB
		);
	});

	it('records the first grow that crosses the watermark, once, with its route', () => {
		const crossings: Array<[number, string | undefined]> = [];
		const memory = granted(
			acquireArena(80 * MIB, 'object-a', {
				initialBytes: 64 * MIB,
				watermarkBytes: 70 * MIB,
				route: () => '/user/login',
				onCross: (mib, route) => crossings.push([mib, route])
			})
		);
		memory.grow(16 * 5);
		expect(crossings).toEqual([]);
		memory.grow(16);
		expect(crossings).toEqual([[70, '/user/login']]);
		expect(arenaCrossing()).toEqual({ atMiB: 70, route: '/user/login' });
		memory.grow(16);
		expect(crossings).toHaveLength(1);
	});

	it('does not record a crossing for a grow the arena refuses', () => {
		const memory = granted(acquireArena(80 * MIB, 'object-a', options(64 * MIB, 70 * MIB)));
		expect(() => memory.grow(16 * 30)).toThrow(RangeError);
		expect(arenaCrossing()).toBeUndefined();
	});
});

describe('whether the growth cap is in force', () => {
	// a run slices on this answer, so it must be true wherever the governor can refuse
	it('stays in force for an exempt phase that runs on an arena', () => {
		const flat = { growthCap: 100, growthExempt: 1 };
		const arena = { growthCap: 100, growthExempt: 1 };
		noteGrant(arena, 100);
		expect(capInForce(flat)).toBe(false);
		expect(capInForce(arena)).toBe(true);
		expect(capInForce({ growthCap: 100 })).toBe(true);
		expect(capInForce({ growthExempt: 0 })).toBe(false);
	});
});

describe('the per-route peaks', () => {
	it('keeps the highest logical peak per path and reports it in MiB', () => {
		const site = {};
		recordLogicalPeak(site, '/', 75.5 * MIB);
		recordLogicalPeak(site, '/', 60 * MIB);
		recordLogicalPeak(site, '/user/login', 1.25 * MIB);
		expect(logicalPeaksOf(site)).toEqual({ '/': 75.5 * MIB, '/user/login': 1.25 * MIB });
		expect(mibTable(logicalPeaksOf(site))).toEqual({ '/': 75.5, '/user/login': 1.3 });
	});
});

describe('the planner choice', () => {
	it('gives an unknown or escalated class the largest arena', () => {
		expect(pickArenaMib(undefined, false)).toBe(104);
		expect(pickArenaMib(40, true)).toBe(104);
	});

	it('sizes a learned class to its peak plus the margin, clamped to the range', () => {
		expect(pickArenaMib(40, false)).toBe(64);
		expect(pickArenaMib(75, false)).toBe(85);
		expect(pickArenaMib(100, false)).toBe(104);
	});
});

describe('the weight table', () => {
	const sqlOf = (site: SitePhpDurableObject) => site.sql as unknown as WeightSql;

	it('writes one row for a new class and none for a repeated peak', () =>
		inObject(freshSite(), async (object) => {
			const table = new WeightTable(sqlOf(object as unknown as SitePhpDurableObject));
			table.load();
			expect(table.note('/', 60)).toBe(true);
			expect(table.writes).toBe(1);
			expect(table.note('/', 60)).toBe(false);
			expect(table.note('/', 63.5)).toBe(false);
			expect(table.writes).toBe(1);
		}));

	it('writes when a peak rises 8 MiB over the stored value, and not before', () =>
		inObject(freshSite(), async (object) => {
			const table = new WeightTable(sqlOf(object as unknown as SitePhpDurableObject));
			table.load();
			table.note('/', 60);
			expect(table.note('/', 67.9)).toBe(false);
			expect(table.note('/', 68)).toBe(true);
			expect(table.writes).toBe(2);
		}));

	it('writes the escalation once, even at an unchanged peak', () =>
		inObject(freshSite(), async (object) => {
			const table = new WeightTable(sqlOf(object as unknown as SitePhpDurableObject));
			table.load();
			table.note('/', 60);
			expect(table.note('/', 60, true)).toBe(true);
			expect(table.note('/', 60, true)).toBe(false);
			expect(table.writes).toBe(2);
			expect(table.plannedBytes('/')).toBe(104 * MIB);
		}));

	it('reads back what it wrote, and sizes the next boot from it', () =>
		inObject(freshSite(), async (object) => {
			const sql = sqlOf(object as unknown as SitePhpDurableObject);
			const written = new WeightTable(sql);
			written.load();
			written.note('/user/login', 40);
			const read = new WeightTable(sql);
			read.load();
			expect(read.writes).toBe(0);
			expect(read.rows.get('/user/login')).toMatchObject({ peakMib: 40, escalated: false });
			expect(read.plannedBytes('/user/login')).toBe(64 * MIB);
			expect(read.plannedBytes('/never-seen')).toBe(104 * MIB);
		}));

	it('escalates a class whose marked run never cleared, on the next boot', () =>
		inObject(freshSite(), async (object) => {
			const sql = sqlOf(object as unknown as SitePhpDurableObject);
			const died = new WeightTable(sql);
			died.load();
			died.note('/', 90);
			died.markRun('/');
			const next = new WeightTable(sql);
			next.load();
			expect(next.rows.get('/')).toMatchObject({ peakMib: 90, escalated: true });
			expect(next.plannedBytes('/')).toBe(104 * MIB);
			expect(
				sql.exec("SELECT class FROM cfw_weight WHERE class LIKE 'run:%'").toArray()
			).toEqual([]);
		}));

	it('leaves a class as it was when its marked run cleared', () =>
		inObject(freshSite(), async (object) => {
			const sql = sqlOf(object as unknown as SitePhpDurableObject);
			const table = new WeightTable(sql);
			table.load();
			table.note('/', 90);
			table.markRun('/');
			table.clearRun('/');
			const next = new WeightTable(sql);
			next.load();
			expect(next.rows.get('/')).toMatchObject({ peakMib: 90, escalated: false });
		}));

	it('marks a run only for a class at 75% of the cap, or one already escalated', () =>
		inObject(freshSite(), async (object) => {
			const table = new WeightTable(sqlOf(object as unknown as SitePhpDurableObject));
			table.load();
			table.note('/near', 75);
			table.note('/far', 74);
			table.note('/esc', 10, true);
			const cap = 100 * MIB;
			expect(table.shouldMark('/near', cap)).toBe(true);
			expect(table.shouldMark('/far', cap)).toBe(false);
			expect(table.shouldMark('/esc', cap)).toBe(true);
			expect(table.shouldMark('/unknown', cap)).toBe(false);
			expect(table.shouldMark('/near', undefined)).toBe(false);
		}));
});
