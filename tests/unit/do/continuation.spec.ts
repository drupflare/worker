import type { CheckpointManifest, CheckpointStore } from '@gmitch215/folio/continuation';
import { CheckpointError, memoryCheckpointStore } from '@gmitch215/folio/continuation';
import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
	bootTrace,
	continuationEnabled,
	continuationPolls,
	continuationStore,
	continuationTrace,
	halvedPagedPolls,
	halvedPolls,
	identityMismatch,
	LOAD_BATCH_PAGES,
	loadByBatch,
	LOCAL_POLLS_PER_SECOND,
	MAX_POLLS,
	MIN_POLLS,
	pagedPolls,
	POLLS_SAFETY,
	saveInPlace,
	traceLine
} from '../../../src/do/continuation';
import {
	captureTree,
	CARRIED_RECORD_BYTES,
	markTreeBoot,
	replayTree
} from '../../../src/do/continuation-files';
import { pagedFactor, pagedPollBudget } from '../../../src/do/slice-budget';
import { stepSlotView } from '../../../src/do/stats';
import type { SiteEnv } from '../../../src/env';

const env = (vars: Record<string, unknown>) => vars as unknown as SiteEnv;

describe('the continuation levers', () => {
	it('is on unless CONTINUATION is 0', () => {
		expect(continuationEnabled(undefined)).toBe(true);
		expect(continuationEnabled(env({}))).toBe(true);
		expect(continuationEnabled(env({ CONTINUATION: '1' }))).toBe(true);
		expect(continuationEnabled(env({ CONTINUATION: '0' }))).toBe(false);
	});

	it('traces only when CONTINUATION_TRACE is 1, in a line of cont: and one JSON object', () => {
		expect(continuationTrace(undefined)).toBe(false);
		expect(continuationTrace(env({ CONTINUATION_TRACE: '0' }))).toBe(false);
		expect(continuationTrace(env({ CONTINUATION_TRACE: '1' }))).toBe(true);
		const line = traceLine('save-start', 1234, 76_087_296, 0, { slice: 2 });
		expect(line.startsWith('cont: ')).toBe(true);
		expect(line).not.toContain('\n');
		expect(JSON.parse(line.slice(6))).toEqual({
			at: 'save-start',
			t: 1234,
			memory: 76_087_296,
			spare: 0,
			slice: 2
		});
	});

	it('names a slice boot as restored, skipped, refused or joined, with the tally at that moment', () => {
		const tally = {
			restored: 1,
			plain: { skipped: 1 },
			refused: { 'rekey failed': 1 },
			restoreCount: 1,
			restoreFiles: 13,
			restoreBytes: 26_411_008,
			restoreFetchMs: 142
		};
		const restored = bootTrace(
			true,
			{ used: true, reason: 'pack image, context equal' },
			tally
		);
		expect(restored).toEqual({
			bootStarted: true,
			bootImageUsed: true,
			bootPlan: 'pack image, context equal',
			bootImageTally: tally
		});
		const skipped = bootTrace(true, { used: false, reason: 'skipped' }, tally);
		expect(skipped).toMatchObject({
			bootStarted: true,
			bootImageUsed: false,
			bootPlan: 'skipped'
		});
		const refused = bootTrace(true, { used: false, reason: 'rekey failed' }, tally);
		expect(refused).toMatchObject({ bootImageUsed: false, bootPlan: 'rekey failed' });
		const joined = bootTrace(false, { used: true, reason: 'pack image, context equal' }, tally);
		expect(joined).toEqual({
			bootStarted: false,
			bootImageUsed: null,
			bootPlan: null,
			bootImageTally: tally
		});
		const line = traceLine('slice-end', 1, 0, 0, refused);
		expect(line).not.toContain('\n');
		expect(JSON.parse(line.slice(6))).toMatchObject({
			at: 'slice-end',
			bootPlan: 'rekey failed'
		});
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
	it('sizes a fresh paged budget by the paged factor, and leaves a retry alone', () => {
		for (const frames of [64, 800, 1300]) {
			const fresh = pagedPolls(700_000, false, frames);
			expect(fresh).toBe(Math.floor(700_000 / pagedFactor(frames)));
			expect(fresh).toBeLessThan(700_000);
			expect(pagedPolls(fresh, true, frames)).toBe(fresh);
		}
	});

	it('never gives a fresh paged slice more polls than the native budget, or fewer than one', () => {
		for (const frames of [1, 64, 512, 800, 1300, 100_000])
			for (const native of [1, 7, 1_000_000, 2_200_000]) {
				const fresh = pagedPolls(native, false, frames);
				expect(fresh).toBeGreaterThanOrEqual(1);
				expect(fresh).toBeLessThanOrEqual(native);
			}
	});

	it('halves a lost paged slice down to the paged floor and never below it', () => {
		const frames = 512;
		const floor = pagedPollBudget(MIN_POLLS, frames);
		let polls = 2_200_000;
		for (let i = 0; i < 40; i++) {
			const next = halvedPagedPolls(polls, frames);
			expect(next).toBeGreaterThanOrEqual(Math.min(floor, polls));
			expect(next).toBeLessThanOrEqual(polls);
			polls = next;
		}
		expect(polls).toBe(floor);
	});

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

const PAGE = 65_536;

/** a memory whose page p holds one distinct byte, so pages hash differently */
function filled(pages: number): WebAssembly.Memory {
	const memory = new WebAssembly.Memory({ initial: pages });
	const bytes = new Uint8Array(memory.buffer);
	for (let p = 0; p < pages; p++) bytes.fill((p % 250) + 1, p * PAGE, (p + 1) * PAGE);
	return memory;
}

/** the in-memory store with a spy on what each call hands it; it copies pages like a SQL store */
function spyStore() {
	const inner = memoryCheckpointStore();
	const seen = { committed: [] as Uint8Array[], pageCalls: [] as number[][] };
	const store: CheckpointStore = {
		latest: () => inner.latest(),
		pages(epoch, indexes) {
			seen.pageCalls.push(indexes);
			return inner.pages(epoch, indexes);
		},
		commit(manifest: CheckpointManifest, pages) {
			seen.committed.push(...pages.values());
			inner.commit(
				manifest,
				new Map([...pages].map(([i, b]) => [i, b.slice()] as [number, Uint8Array]))
			);
		}
	};
	return { store, seen, inner };
}

describe('saveInPlace', () => {
	it('hands the store views of the live memory, not copies of its pages', () => {
		const memory = filled(40);
		const { store, seen } = spyStore();
		expect(saveInPlace(store, memory).epoch).toBe(1);
		expect(seen.committed).toHaveLength(40);
		for (const view of seen.committed) expect(view.buffer).toBe(memory.buffer);
	});

	it('writes only the pages that changed since the last epoch', () => {
		const memory = filled(40);
		const { store, seen } = spyStore();
		saveInPlace(store, memory);
		new Uint8Array(memory.buffer)[3 * PAGE + 5] = 0xff;
		seen.committed.length = 0;
		expect(saveInPlace(store, memory).epoch).toBe(2);
		expect(seen.committed).toHaveLength(1);
	});
});

describe('loadByBatch', () => {
	it('round-trips a memory and reads no more than a batch of pages per call', () => {
		const source = filled(40);
		const { store, seen } = spyStore();
		saveInPlace(store, source);
		const target = new WebAssembly.Memory({ initial: 40 });
		expect(loadByBatch(store, target)).toEqual({ epoch: 1 });
		expect(new Uint8Array(target.buffer)).toEqual(new Uint8Array(source.buffer));
		expect(seen.pageCalls).toHaveLength(Math.ceil(40 / LOAD_BATCH_PAGES));
		for (const call of seen.pageCalls)
			expect(call.length).toBeLessThanOrEqual(LOAD_BATCH_PAGES);
	});

	it('refuses a smaller memory, which the boot sizes beforehand, and a larger one', () => {
		const { store } = spyStore();
		saveInPlace(store, filled(20));
		const small = new WebAssembly.Memory({ initial: 4 });
		expect(() => loadByBatch(store, small)).toThrow(/size it before the interpreter binds it/);
		expect(small.buffer.byteLength).toBe(4 * PAGE);
		expect(loadByBatch(store, new WebAssembly.Memory({ initial: 20 }))).toEqual({ epoch: 1 });
		expect(() => loadByBatch(store, new WebAssembly.Memory({ initial: 21 }))).toThrow(
			CheckpointError
		);
	});

	it('answers undefined for an empty store and refuses a page that fails its hash', () => {
		expect(
			loadByBatch(spyStore().store, new WebAssembly.Memory({ initial: 1 }))
		).toBeUndefined();
		const { store, inner } = spyStore();
		saveInPlace(store, filled(20));
		const copy = inner.pages(1, [7]).get(7)!;
		copy[0] = copy[0]! ^ 1;
		expect(() => loadByBatch(store, new WebAssembly.Memory({ initial: 20 }))).toThrow(
			/page 7 fails its hash/
		);
	});
});

describe('the file tree a checkpoint carries', () => {
	const boot = {
		dirs: [
			'/drupal',
			'/drupal/sites',
			'/drupal/sites/default',
			'/drupal/sites/default/files',
			'/drupal/sites/default/files/cache',
			'/tmp'
		],
		files: { '/drupal/sites/default/files/cache/a.bin': 'boot' }
	};
	// an in-memory mount with the calls the carry makes; a boot entry has timestamp 0, a write since the mark does not
	const mount = (start: typeof boot) => {
		const dirs = new Set(start.dirs);
		const files = new Map(
			Object.entries(start.files).map(([p, s]) => [p, new TextEncoder().encode(s)])
		);
		const stamps = new Map<string, number>();
		const parent = (path: string) => path.slice(0, path.lastIndexOf('/'));
		return {
			analyzePath: (path: string) => ({ exists: dirs.has(path) || files.has(path) }),
			readdir: (dir: string) =>
				[...dirs, ...files.keys()]
					.filter((p) => parent(p) === dir)
					.map((p) => p.slice(dir.length + 1)),
			lookupPath: (path: string) => ({
				node: { mode: dirs.has(path) ? 1 : 2, timestamp: stamps.get(path) ?? 0 }
			}),
			isDir: (mode: number) => mode === 1,
			isFile: (mode: number) => mode === 2,
			readFile: (path: string) => files.get(path)!,
			stat: (path: string) => ({ size: files.get(path)!.byteLength }),
			unlink: (path: string) => void files.delete(path),
			rmdir: (path: string) => void dirs.delete(path),
			mkdir: (path: string) => void dirs.add(path),
			writeFile: (path: string, data: Uint8Array | string) => {
				files.set(
					path,
					typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
				);
				stamps.set(path, Date.now() + 1000);
			},
			analyzed: () => ({ dirs: [...dirs], files: [...files.keys()] })
		};
	};

	it('removes a boot directory the slice removed, so it does not come back on resume', () => {
		const live = mount(boot);
		markTreeBoot(live);
		live.unlink('/drupal/sites/default/files/cache/a.bin');
		live.rmdir('/drupal/sites/default/files/cache');
		const carried = captureTree(live);
		const resumed = mount(boot);
		replayTree(resumed, carried);
		expect(resumed.analyzed().dirs).not.toContain('/drupal/sites/default/files/cache');
		expect(resumed.analyzed().files).not.toContain('/drupal/sites/default/files/cache/a.bin');
	});

	it('does not carry a directory the slice made and removed again', () => {
		const live = mount(boot);
		markTreeBoot(live);
		live.mkdir('/tmp/scratch');
		live.rmdir('/tmp/scratch');
		expect(captureTree(live).dirs).toEqual([]);
	});

	it('counts a changed file by the bytes the record holds, so compiled text fits the cap', () => {
		const live = mount(boot);
		markTreeBoot(live);
		const php = '<?php class Compiled { public function render() { return "x"; } }\n'.repeat(
			12_000
		);
		live.writeFile('/tmp/compiled.php', php);
		const carried = captureTree(live);
		const file = carried.files[0]!;
		expect(file.size).toBe(php.length);
		expect(file.z).toBe(true);
		expect(carried.bytes).toBeLessThan(CARRIED_RECORD_BYTES);
		expect(carried.bytes).toBeLessThan(php.length / 4);
		const resumed = mount(boot);
		replayTree(resumed, carried);
		expect(new TextDecoder().decode(resumed.readFile('/tmp/compiled.php'))).toBe(php);
	});

	it('carries bytes that do not compress as they are and still restores them', () => {
		const live = mount(boot);
		markTreeBoot(live);
		const noise = Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) >>> 24);
		live.writeFile('/tmp/noise.bin', noise);
		const carried = captureTree(live);
		const resumed = mount(boot);
		replayTree(resumed, carried);
		expect([...resumed.readFile('/tmp/noise.bin')]).toEqual([...noise]);
	});

	it('replays a carried file an earlier build deflated with fflate', () => {
		const text = 'carried by the fflate build\n'.repeat(200);
		const raw = new TextEncoder().encode(text);
		const packed = deflateSync(raw);
		const files = [
			{
				path: '/tmp/old.txt',
				size: raw.length,
				data: btoa(String.fromCharCode(...packed)),
				z: true as const
			}
		];
		const resumed = mount(boot);
		replayTree(resumed, { files, removed: [] });
		expect(new TextDecoder().decode(resumed.readFile('/tmp/old.txt'))).toBe(text);
	});

	it('refuses a carried file whose bytes do not match its recorded size', () => {
		const resumed = mount(boot);
		const files = [{ path: '/tmp/a.txt', size: 9, data: btoa('abc') }];
		expect(() => replayTree(resumed, { files, removed: [] })).toThrow(/expected 9/);
	});
});

describe('the step slot view on /serve-stats', () => {
	const job = {
		name: 'cfw_rebuild',
		plan: ['rebuild_container'],
		next: 0,
		startedAt: 1000,
		cont: { slices: 3, polls: 40, idle: 1, escalated: true }
	};

	it('names the job that holds the slot and its open cut', () => {
		expect(stepSlotView(JSON.stringify(job))).toEqual({
			name: 'cfw_rebuild',
			next: 0,
			steps: 1,
			startedAt: 1000,
			failure: null,
			cont: { slices: 3, polls: 40, idle: 1, escalated: true }
		});
	});

	it('reports no cut when the job has no checkpoint', () => {
		const view = stepSlotView(JSON.stringify({ ...job, cont: undefined }));
		expect(view?.['cont']).toBeNull();
	});

	it('answers null for an empty slot and a marker for a value it cannot read', () => {
		expect(stepSlotView(null)).toBeNull();
		expect(stepSlotView('{not json')).toEqual({ unreadable: true });
	});
});
