import { AsyncResource } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { admissionStats, admit, resetAdmissionForTest } from '../../../src/do/admission';
import { ownerHash } from '../../../src/do/arena';
import { takeSpareMemory } from '../../../src/do/isolate';
import { advanceRebuild, REBUILD_JOB } from '../../../src/do/rebuild';
import {
	LEASE_FREE_ROUTES,
	OWN_HANDLING_ROUTES,
	SELF_GUARDED_ROUTES
} from '../../../src/do/route-gates';
import { ROUTES } from '../../../src/do/routes/index';
import { acquireLease, releaseLease } from '../../../src/do/slice-lease';
import { busyGates } from '../../../src/do/stats';
import { advanceStepJob } from '../../../src/do/stepper';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import { differing, digestTables } from '../../helpers/db-digest';
import { freshSite, inObject, queuePath, type ServeDo, tick } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 900_000;
const CHAINS = 20;
// the deployed sync took 2.7 to 3.6 s; the local stand-in holds the slice in the same await
const WINDOW_MS = 150;
// events land on one of the first awaited syncs after a slice runs PHP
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
	'KEEL_PREWARM',
	'KEEL_SLICE_WALL_MS'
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
		// timers made here belong to no slice, as a second invocation's would not
		const outside = new AsyncResource('inject');
		storage.sync = async () => {
			// the attempt row's sync runs in the background and holds nothing; the awaited syncs
			// after the slice's PHP are where a second invocation can reach a held slice
			const attempt = /markAttempt/.test(new Error().stack ?? '');
			await real();
			if (attempt) return;
			const n = ++count;
			const php = host(site).php;
			const mine = events.filter((e) => e.park === n);
			const fired = Promise.all(
				mine.map(
					(e) =>
						new Promise<Fired>((resolve) =>
							outside.runInAsyncScope(() =>
								setTimeout(() => resolve(fire(site, e.call)), e.at)
							)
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
	4: { ok: true },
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
				deferredDrops: 0,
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
					// a drop from a second invocation waits for the lease, so the slice keeps its own
					expect(
						p.kept,
						`${where} park ${p.n} lost its interpreter; fired ${JSON.stringify(p.fired)}`
					).toBe(true);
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
				expect(lost.length, `${where} lost outcomes`).toBe(0);
				const performed = lines.filter((t) => t['at'] === 'php-drop-performed').length;
				expect(performed, `${where} drops performed at release`).toBe(droppedParks);

				const { buckets, outside } = sliceBuckets(lines);
				expect(outside, `${where} boots outside a slice`).toBe(0);
				for (const b of buckets) {
					expect(b.boots, `${where} boots in one slice`).toBe(1);
					const key = `${b.lost ? 'lost' : 'kept'}:${b.boots}`;
					summary.boots[key] = (summary.boots[key] ?? 0) + 1;
				}
				expect(buckets.filter((b) => b.lost).length, `${where} lost slices`).toBe(0);

				summary.chains += 1;
				summary.chosen += events.length;
				summary.fired += firedAll.length;
				summary.deferredDrops += performed;
			}
			spy.mockRestore();
			console.log(`L5 summary ${JSON.stringify(summary)}`);
		},
		REQUEST_TIMEOUT
	);
});

const phpish = (site: ServeDo) =>
	site as unknown as { runJson(code: string): Promise<unknown>; parkState(): Promise<unknown> };
const alarmish = (site: ServeDo) =>
	site as unknown as {
		alarm(): Promise<unknown>;
		setAlarmAt(ms: number, exact?: boolean): Promise<void>;
		storage: { getAlarm(): Promise<number | null> };
	};

describe('owner routes and alarms wait for a held lease', () => {
	beforeEach(() => {
		resetAdmissionForTest();
	});
	afterEach(() => {
		resetAdmissionForTest();
		vi.restoreAllMocks();
	});

	it('answers a route that may run PHP busy once the slice bound passes, and runs nothing', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			vars(site).KEEL_SLICE_WALL_MS = '40';
			const lease = acquireLease(site as never)!;
			const sentinel = {};
			host(site).php = sentinel;
			const runJson = vi.spyOn(phpish(site), 'runJson');
			try {
				const res = await site.fetch(new Request('https://do.local/__php'));
				expect(res.status).toBe(503);
				expect(res.headers.get('x-cfw-busy')).toBe('slice');
				expect(runJson).not.toHaveBeenCalled();
				expect(host(site).php).toBe(sentinel);
			} finally {
				releaseLease(site as never, lease);
				host(site).php = undefined;
			}
		});
	});

	it('queues a route that may run PHP behind a slice, then serves it when the slice ends', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const lease = acquireLease(site as never)!;
			const runJson = vi
				.spyOn(phpish(site), 'runJson')
				.mockResolvedValue({ v: '8.5', e: [] } as never);
			setTimeout(() => releaseLease(site as never, lease), 30);
			const res = await site.fetch(new Request('https://do.local/__php'));
			expect(res.status).toBe(200);
			expect(res.headers.get('x-cfw-busy')).toBeNull();
			expect(runJson).toHaveBeenCalledTimes(1);
		});
	});

	it('queues a visitor render behind a slice that ends inside the bound', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const lease = acquireLease(site as never)!;
			setTimeout(() => releaseLease(site as never, lease), 30);
			const t0 = Date.now();
			const res = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
			expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
			expect(res.headers.get('x-cfw-busy')).toBeNull();
		});
	});

	it('answers a visitor render busy once a held slice passes its bound', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			vars(site).KEEL_SLICE_WALL_MS = '40';
			const lease = acquireLease(site as never)!;
			try {
				const res = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				expect(res.status).toBe(503);
				expect(res.headers.get('x-cfw-busy')).toBe('slice');
			} finally {
				releaseLease(site as never, lease);
			}
		});
	});

	it('answers a lease-free route and the stats read while a lease is held', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const lease = acquireLease(site as never)!;
			const before = busyGates.lease;
			try {
				const deployment = await site.fetch(new Request('https://do.local/__deployment'));
				expect(deployment.status).toBe(200);
				const stats = await site.fetch(new Request('https://do.local/__serve-stats'));
				expect(stats.status).toBe(200);
				expect(busyGates.lease).toBe(before);
			} finally {
				releaseLease(site as never, lease);
			}
		});
	});

	it('runs no PHP for the stats read, probe or exec, while a lease is held', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const lease = acquireLease(site as never)!;
			const sentinel = {};
			host(site).php = sentinel;
			const runJson = vi.spyOn(phpish(site), 'runJson');
			const probe = vi.spyOn(phpish(site), 'parkState');
			try {
				const res = await site.fetch(new Request('https://do.local/__serve-stats?exec=1'));
				expect(res.status).toBe(200);
				expect(runJson).not.toHaveBeenCalled();
				expect(probe).not.toHaveBeenCalled();
				expect(host(site).php).toBe(sentinel);
			} finally {
				releaseLease(site as never, lease);
				host(site).php = undefined;
			}
		});
	});

	it('leaves the advance route its own busy answer under a lease', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const lease = acquireLease(site as never)!;
			try {
				const res = await site.fetch(
					new Request('https://do.local/__rebuild?kind=container')
				);
				expect(res.status).toBe(202);
				expect(res.headers.get('x-cfw-busy')).toBeNull();
				expect(await res.json()).toMatchObject({ busy: true, poll: '/__rebuild' });
			} finally {
				releaseLease(site as never, lease);
			}
		});
	});

	it('refuses a stepped slice while another holds the isolate slot, and gives its lease back', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			let open!: () => void;
			const held = admit('other', () => new Promise<void>((resolve) => (open = resolve)), {
				waitMs: 5_000
			});
			const plan = vi.fn().mockRejectedValue(new Error('ran'));
			try {
				// flag off, control: the slot is not consulted and the job runs
				delete vars(site).KEEL_ADMISSION;
				await expect(
					advanceStepJob(site as never, 'probe', plan, () => '')
				).rejects.toThrow('ran');
				expect(plan).toHaveBeenCalledTimes(1);

				vars(site).KEEL_ADMISSION = '1';
				vars(site).KEEL_ADMISSION_WAIT_MS = '30';
				const out = await advanceStepJob(site as never, 'probe', plan, () => '');
				expect(out).toEqual({ state: 'busy' });
				expect(plan).toHaveBeenCalledTimes(1);
				expect((site as unknown as { sliceLease?: unknown }).sliceLease).toBeUndefined();
			} finally {
				open();
				await held;
				resetAdmissionForTest();
			}
		});
	});

	it('queues a second owner route behind the admission slot only when KEEL_ADMISSION is on', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			const spy = vi.spyOn(phpish(site), 'runJson').mockResolvedValue({});

			// flag off, control: both run, and nothing is queued at admission
			delete vars(site).KEEL_ADMISSION;
			let open!: () => void;
			let blocked = new Promise<void>((resolve) => (open = resolve));
			spy.mockImplementationOnce(async () => {
				await blocked;
				return {};
			});
			const offA = site.fetch(new Request('https://do.local/__php'));
			const offB = site.fetch(new Request('https://do.local/__php'));
			await tick(20);
			expect(admissionStats()).toMatchObject({ admitted: 0, depth: 0 });
			open();
			expect((await offA).status).toBe(200);
			expect((await offB).status).toBe(200);

			// flag on: the second waits at admission while the first holds the slot
			vars(site).KEEL_ADMISSION = '1';
			vars(site).KEEL_ADMISSION_WAIT_MS = '5000';
			blocked = new Promise<void>((resolve) => (open = resolve));
			spy.mockImplementationOnce(async () => {
				await blocked;
				return {};
			});
			const onA = site.fetch(new Request('https://do.local/__php'));
			const onB = site.fetch(new Request('https://do.local/__php'));
			await tick(20);
			expect(admissionStats()).toMatchObject({ depth: 1, heldBy: 'route:/__php' });
			open();
			expect((await onA).status).toBe(200);
			expect((await onB).status).toBe(200);
			expect(admissionStats()).toMatchObject({ admitted: 2, depth: 0 });
		});
	});

	it('refuses an owner route that waits past KEEL_ADMISSION_WAIT_MS, naming the holder by hash', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			vars(site).KEEL_ADMISSION = '1';
			vars(site).KEEL_ADMISSION_WAIT_MS = '20';
			// a held request asks again until its hold runs out; none here, so one refusal
			vars(site).REBUILD_HOLD_MS = '0';
			let open!: () => void;
			const blocked = new Promise<void>((resolve) => (open = resolve));
			const spy = vi.spyOn(phpish(site), 'runJson').mockResolvedValue({});
			spy.mockImplementationOnce(async () => {
				await blocked;
				return {};
			});
			const first = site.fetch(new Request('https://do.local/__php'));
			await tick(5);
			const refused = await site.fetch(new Request('https://do.local/__php'));
			expect(refused.status).toBe(503);
			expect(refused.headers.get('x-cfw-busy')).toBe('admission');
			const body = (await refused.json()) as { heldBy: string };
			expect(body.heldBy).toBe(ownerHash('route:/__php'));
			expect(JSON.stringify(body)).not.toContain('route:');
			open();
			expect((await first).status).toBe(200);
			expect(admissionStats().rejected).toBe(1);
		});
	});

	it('skips an alarm that fires under a lease: no PHP runs and the alarm moves to a short re-arm', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			setUp(site);
			// queued work, so an unskipped firing has a fill to run
			queuePath(site, '/alarm-probe', { arm: false });
			const far = Date.now() + 3_600_000;
			await alarmish(site).setAlarmAt(far, true);
			const lease = acquireLease(site as never)!;
			const sentinel = {};
			host(site).php = sentinel;
			const runJson = vi.spyOn(phpish(site), 'runJson');
			try {
				await alarmish(site).alarm();
				expect(runJson).not.toHaveBeenCalled();
				expect(host(site).php).toBe(sentinel);
				const armed = await alarmish(site).storage.getAlarm();
				expect(armed).not.toBeNull();
				expect(armed as number).toBeLessThan(far);
				expect(armed as number).toBeLessThanOrEqual(Date.now() + 2_000);
			} finally {
				releaseLease(site as never, lease);
				host(site).php = undefined;
			}
		});
	});

	it('names only routes the table holds in each exemption list', () => {
		for (const name of [...SELF_GUARDED_ROUTES, ...OWN_HANDLING_ROUTES, ...LEASE_FREE_ROUTES]) {
			expect(Object.hasOwn(ROUTES, name), name).toBe(true);
		}
	});
});
