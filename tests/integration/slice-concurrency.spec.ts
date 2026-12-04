import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeSpareMemory } from '../../src/do/isolate';
import { advanceRebuild, REBUILD_JOB } from '../../src/do/rebuild';
import { advanceStepJob } from '../../src/do/stepper';
import { elasticArm } from '../../src/runtime/elastic-binary-call';
import { differing, digestTables } from '../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;
const CHAINS = 20;
// the deployed sync took 2.7 to 3.6 s; the local stand-in holds the slice in the same await
const WINDOW_MS = 150;
// events land on one of the first markAttempt parks, which every two-step paged chain reaches
const PARKS = 4;
const PLAN = ['a', 'b'];
const PAGED: Record<string, string> = {
	ELASTIC_FRAMES: '64',
	ELASTIC_STORE: 'tiered:1',
	ELASTIC_TRIGGER: 'always',
	CONTINUATION_POLLS: '8000',
	REBUILD_STEPPED: '1',
	STEP_FLOOR_MS: '1',
	KEEL_TRACE: '1'
};
const KEYS = [
	'CONTINUATION',
	'CONTINUATION_POLLS',
	'CONTINUATION_STORE',
	'ELASTIC_FRAMES',
	'ELASTIC_ARM',
	'ELASTIC_STORE',
	'ELASTIC_CAP_MIB',
	'ELASTIC_SPILL_ROWS',
	'ELASTIC_TRIGGER',
	'KEEL_PAGED_BUDGET',
	'KEEL_ONE_MEMORY',
	'KEEL_TRACE',
	'ARENA_MIB',
	'REBUILD_STEPPED',
	'GROWTH_CAP_BYTES',
	'GROWTH_GOVERNOR',
	'KEEL_CUT',
	'KEEL_WRITE_BUDGET',
	'KEEL_PREWARM'
];

// 1 advanceRebuild, 2 advanceStepJob, 3 drop, 4 drop then ensurePhp, 5 the /__rebuild route, 6 a
// request through the serve gate on an object whose boot rebuilt the container
type CallId = 1 | 2 | 3 | 4 | 5 | 6;
interface Event {
	call: CallId;
	park: number;
	at: number;
}
interface Fired {
	call: CallId;
	ok: boolean;
	value?: unknown;
	error?: string;
}
interface ParkRecord {
	n: number;
	had: boolean;
	kept: boolean;
	fired: Fired[];
}
type Outcome = Awaited<ReturnType<typeof advanceStepJob>>;
type Syncable = { sync(): Promise<void> };

const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;
const host = (s: ServeDo) => s as unknown as { php?: unknown };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** a loop that writes rows through the host, moves the working directory and ends in a reply */
const LOOP = (iterations = 20_000) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < ${iterations}; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

function setUp(site: ServeDo): void {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS step_probe (v TEXT)');
	site.sql.exec('DELETE FROM step_probe');
	for (const k of KEYS) delete vars(site)[k];
	Object.assign(vars(site), PAGED);
	(site as { elasticArm?: unknown }).elasticArm = elasticArm;
}

const rowsOf = (site: ServeDo) =>
	site.sql
		.exec('SELECT v FROM step_probe ORDER BY rowid')
		.toArray()
		.map((r) => r['v']);

/** a seeded generator, so a chain's injections are the same on every run with its seed */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** one to five injections, each a call, the park it lands on and its offset in the window */
function eventsFor(seed: number): Event[] {
	const rand = mulberry32(seed);
	const count = 1 + Math.floor(rand() * 5);
	return Array.from({ length: count }, () => ({
		call: (1 + Math.floor(rand() * 6)) as CallId,
		park: 1 + Math.floor(rand() * PARKS),
		at: Math.floor(rand() * WINDOW_MS * 0.9)
	}));
}

/**
 * Runs one injected call on the same instance while the slice is parked. The guards are instance
 * fields, so a re-entry here reaches the same lease and interpreter checks a second invocation would.
 */
async function fire(site: ServeDo, call: CallId): Promise<Fired> {
	try {
		switch (call) {
			case 1: {
				const a = await advanceRebuild(site as never);
				return {
					call,
					ok: true,
					value: { status: a.status, busy: (a as { busy?: boolean }).busy, body: a.body }
				};
			}
			case 2: {
				const o = await advanceStepJob(
					site as never,
					REBUILD_JOB,
					async () => PLAN,
					() => LOOP()
				);
				return { call, ok: true, value: o.state };
			}
			case 3:
				site.dropInterpreter();
				host(site).php = undefined;
				return { call, ok: true };
			case 4:
				site.dropInterpreter();
				host(site).php = undefined;
				await site.ensurePhp();
				return { call, ok: true };
			case 5: {
				const r = await site.fetch(
					new Request('https://do.local/__rebuild?kind=container')
				);
				return { call, ok: true, value: { status: r.status, body: await r.json() } };
			}
			case 6: {
				(site as unknown as { rebuildBoot: boolean }).rebuildBoot = true;
				const r = await site.fetch(new Request('https://do.local/__serve-stats'));
				return { call, ok: true, value: { status: r.status } };
			}
		}
	} catch (e) {
		return { call, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
	}
}

/**
 * One paged two-step chain, advanced invocation by invocation as the poller does. The sync wrapper
 * fires the events that land on each markAttempt park while the slice is held in the sync.
 */
async function run(stub: DurableObjectStub, events: Event[]) {
	return inObject(stub, async (site: ServeDo) => {
		setUp(site);
		const parks: ParkRecord[] = [];
		let count = 0;
		const storage = (site as unknown as { storage: Syncable }).storage;
		const real = storage.sync.bind(storage);
		storage.sync = async () => {
			// the attempt row's sync is the one called from markAttempt; the post-slice sync is not
			const attempt = /markAttempt/.test(new Error().stack ?? '');
			await real();
			if (!attempt) return sleep(WINDOW_MS);
			const n = ++count;
			const php = host(site).php;
			const mine = events.filter((e) => e.park === n);
			const fired = Promise.all(
				mine.map(
					(e) =>
						new Promise<Fired>((resolve) =>
							setTimeout(() => resolve(fire(site, e.call)), e.at)
						)
				)
			);
			await sleep(WINDOW_MS);
			const done = await fired;
			parks.push({ n, had: php !== undefined, kept: host(site).php === php, fired: done });
		};
		const outcomes: Outcome[] = [];
		const errors: string[] = [];
		let busy = 0;
		try {
			for (let i = 0; i < 200; i++) {
				const out = await advanceStepJob(
					site as never,
					REBUILD_JOB,
					async () => PLAN,
					() => LOOP()
				);
				if (out.state === 'busy') {
					busy++;
					await sleep(20);
					continue;
				}
				outcomes.push(out);
				if (out.state !== 'more') break;
				site.dropInterpreter();
			}
		} catch (e) {
			errors.push(`${(e as Error).name}: ${(e as Error).message}`);
		}
		return {
			outcomes,
			end: outcomes.at(-1),
			errors,
			busy,
			parks,
			rows: rowsOf(site),
			digest: digestTables(site)
		};
	});
}

/** the `keel:` trace lines a console spy recorded since its mark, parsed */
function traces(calls: unknown[][]): Record<string, unknown>[] {
	return calls
		.map((c) => String(c[0]))
		.filter((s) => s.startsWith('keel: '))
		.map((s) => JSON.parse(s.slice('keel: '.length)) as Record<string, unknown>);
}

/** the boots a slice made, from its `paged-start` to the next; a lost slice is named by `slice-lost` */
function sliceBuckets(lines: Record<string, unknown>[]) {
	const buckets: { boots: number; lost: boolean }[] = [];
	let outside = 0;
	for (const t of lines) {
		const open = buckets.at(-1);
		if (t['at'] === 'paged-start') buckets.push({ boots: 0, lost: false });
		else if (t['at'] === 'boot-begin') {
			if (open) open.boots += 1;
			else outside += 1;
		} else if (t['at'] === 'slice-lost' && open) open.lost = true;
	}
	return { buckets, outside };
}

const EXPECT_CALL: Record<CallId, Partial<Fired>> = {
	1: { ok: true, value: { status: 202, busy: true } },
	2: { ok: true, value: 'busy' },
	3: { ok: true },
	4: { ok: false, error: expect.stringMatching(/^SliceInterpreterLost: /) },
	5: { ok: true, value: { status: 202, body: { busy: true } } },
	6: { ok: true, value: { status: 200 } }
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe('paged slices under concurrent invocations on one object', () => {
	beforeEach(() => {
		takeSpareMemory();
	});

	it(
		`equals an undisturbed chain across ${CHAINS} seeded chains, and every injected call answers as designed`,
		async () => {
			const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
			const ref = await run(freshSite(), []);
			expect(ref.end?.state).toBe('done');
			expect(ref.errors).toEqual([]);

			const summary = {
				chains: 0,
				chosen: 0,
				fired: 0,
				retriedSlices: 0,
				busyAnswers: 0,
				boots: {} as Record<string, number>
			};
			for (let i = 0; i < CHAINS; i++) {
				const seed = 9000 + i;
				const where = `seed ${seed}`;
				const events = eventsFor(seed);
				const mark = spy.mock.calls.length;
				const got = await run(freshSite(), events);
				const lines = traces(spy.mock.calls.slice(mark));
				const end = got.end as { state: string; reply?: unknown } | undefined;

				expect(got.errors, where).toEqual([]);
				expect(end?.state, where).toBe('done');
				expect(
					got.outcomes.some((o) => o.state === 'failed'),
					where
				).toBe(false);
				expect(end?.reply, where).toEqual((ref.end as { reply?: unknown }).reply);
				expect(got.rows, where).toEqual(ref.rows);
				expect(differing(got.digest, ref.digest), where).toEqual([]);

				// a restart at index 0 would move `next` backwards after a commit
				const nexts = got.outcomes.map((o) => (o.state === 'busy' ? -1 : o.job.next));
				expect(
					nexts.every((n, j) => j === 0 || n >= nexts[j - 1]!),
					`${where} next moved backwards: ${nexts}`
				).toBe(true);

				const firedAll = got.parks.flatMap((p) => p.fired);
				expect(firedAll.length, where).toBe(events.length);
				for (const p of got.parks) {
					const dropped = p.fired.some((f) => f.call === 3 || f.call === 4);
					expect(p.had, `${where} park ${p.n} had no interpreter`).toBe(true);
					expect(
						p.kept,
						`${where} park ${p.n} kept interpreter; fired ${JSON.stringify(p.fired)}`
					).toBe(!dropped);
					for (const f of p.fired) {
						expect(f, `${where} park ${p.n} call ${f.call}`).toMatchObject(
							EXPECT_CALL[f.call]
						);
						if (f.call === 1 || f.call === 2 || f.call === 5) summary.busyAnswers += 1;
					}
				}

				const droppedParks = got.parks.filter((p) =>
					p.fired.some((f) => f.call === 3 || f.call === 4)
				).length;
				const lost = got.outcomes.filter((o) => o.state === 'more' && o.why === 'lost');
				expect(lost.length, `${where} lost outcomes`).toBe(droppedParks);

				const { buckets, outside } = sliceBuckets(lines);
				expect(outside, `${where} boots outside a slice`).toBe(0);
				for (const b of buckets) {
					expect(b.boots, `${where} boots in one slice`).toBeLessThanOrEqual(1);
					if (!b.lost) expect(b.boots, `${where} boots in a kept slice`).toBe(1);
					const key = `${b.lost ? 'lost' : 'kept'}:${b.boots}`;
					summary.boots[key] = (summary.boots[key] ?? 0) + 1;
				}
				expect(buckets.filter((b) => b.lost).length, `${where} lost slices`).toBe(
					droppedParks
				);

				summary.chains += 1;
				summary.chosen += events.length;
				summary.fired += firedAll.length;
				summary.retriedSlices += lost.length;
			}
			spy.mockRestore();
			console.log(`L5 summary ${JSON.stringify(summary)}`);
		},
		REQUEST_TIMEOUT
	);
});
