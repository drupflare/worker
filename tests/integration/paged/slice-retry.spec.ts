import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlarmContext } from '../../../src/do/alarm/context';
import { rebuildPhase } from '../../../src/do/alarm/stepped';
import { markContainerDrop } from '../../../src/do/container-drop';
import type { AttemptNotes, ContAttempt, SlicePhase } from '../../../src/do/continuation';
import { SliceStalled } from '../../../src/do/deadline';
import { REBUILD_LAST_KEY, STEP_JOB_KEY } from '../../../src/do/keys';
import { advanceRebuild, REBUILD_JOB, REBUILD_STEP, rebuildJob } from '../../../src/do/rebuild';
import { enable } from '../../../src/do/routes/packages';
import { pagedPollBudget, SliceOverrun } from '../../../src/do/slice-budget';
import {
	acquireLease,
	releaseLease,
	SliceInterpreterLost,
	type LeaseHost
} from '../../../src/do/slice-lease';
import {
	abandonStepJob,
	advanceStepJob,
	clearStepJob,
	type StepJob
} from '../../../src/do/stepper';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import { differing, digestTables } from '../../helpers/db-digest';
import { freshSite, inObject, markProvisioned, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

const asSite = (site: ServeDo) => site as never;
const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;
const leaseHost = (site: ServeDo) => site as unknown as LeaseHost;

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
	'KEEL_OVERRUN_ABORT'
];

/** the settings of one run; the env object is shared across objects, so a run clears what the last set */
function probe(site: ServeDo, set: Record<string, string> = {}, arm = true) {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS step_probe (v TEXT)');
	site.sql.exec('DELETE FROM step_probe');
	clearStepJob(asSite(site));
	for (const k of KEYS) delete vars(site)[k];
	vars(site)['STEP_FLOOR_MS'] = '1';
	Object.assign(vars(site), set);
	(site as { elasticArm?: unknown }).elasticArm = arm ? elasticArm : undefined;
}

const PAGED = {
	ELASTIC_FRAMES: '64',
	ELASTIC_STORE: 'tiered:1',
	ELASTIC_TRIGGER: 'always',
	CONTINUATION_POLLS: '8000',
	// an overrun resets the object in production; here the retry bookkeeping is what is under test
	KEEL_OVERRUN_ABORT: '0'
};

const rowsOf = (site: ServeDo) =>
	site.sql
		.exec('SELECT v FROM step_probe ORDER BY rowid')
		.toArray()
		.map((r) => r['v']);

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

/** a step that writes one row and reports ok */
const rec = (step: string) => `<?php
$f = vrzno_env('cfwSqlExec');
$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('${step}')", 'params' => []])));
echo json_encode(['ok' => true, 'added' => ['${step}']]);
`;

type Outcome = Awaited<ReturnType<typeof advanceStepJob>>;

/** advances until the job ends, dropping the interpreter between invocations as a new isolate would */
async function drive(
	site: ServeDo,
	fragment: (step: string) => string,
	plan = ['a'],
	after?: (outcome: Outcome) => void
) {
	const outcomes: Outcome[] = [];
	for (let i = 0; i < 80; i++) {
		const outcome = await advanceStepJob(asSite(site), 'op', async () => plan, fragment);
		outcomes.push(outcome);
		after?.(outcome);
		if (outcome.state !== 'more') break;
		site.dropInterpreter();
	}
	const end = outcomes.at(-1)!;
	return {
		outcomes,
		end,
		reply: end.state === 'done' ? end.reply : undefined,
		rows: rowsOf(site)
	};
}

/** the unsliced flat run every retried run is compared with */
async function control() {
	return inObject(freshSite(), async (site: ServeDo) => {
		probe(site, { CONTINUATION: '0' }, false);
		await site.ensurePhp();
		const ran = await drive(site, () => LOOP());
		return { reply: ran.reply, rows: ran.rows, digest: digestTables(site) };
	});
}

/**
 * Fails the `ensurePhp` calls `pick` names, before PHP runs. Returns the flag each call was made
 * with: whether a paged session was live, so a spec can prove no slice ran flat.
 */
function lose(site: ServeDo, pick: (call: number) => boolean, make: () => Error): boolean[] {
	const real = site.ensurePhp.bind(site) as (opts?: unknown) => Promise<unknown>;
	const seen: boolean[] = [];
	Object.assign(site, {
		ensurePhp: async (opts?: unknown) => {
			seen.push(
				Boolean(
					(site as unknown as { seamOverride?: { elastic?: unknown } }).seamOverride
						?.elastic
				)
			);
			if (pick(seen.length)) throw make();
			return real(opts);
		}
	});
	return seen;
}

/** a pick that fires once, at the first call made while the stored job holds a checkpoint */
function onceWithCheckpoint(site: ServeDo): (call: number) => boolean {
	let fired = false;
	return () => {
		if (fired) return false;
		const raw = site.metaGet(STEP_JOB_KEY);
		fired = raw !== null && (JSON.parse(raw) as StepJob).cont !== undefined;
		return fired;
	};
}

/** the `next` of the stored job, or -1 when none is stored */
function nextOf(site: ServeDo): number {
	const raw = site.metaGet(STEP_JOB_KEY);
	return raw ? (JSON.parse(raw) as StepJob).next : -1;
}

/** the `keel:` trace lines a console spy recorded, parsed */
function traces(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
	return spy.mock.calls
		.map((c) => String(c[0]))
		.filter((s) => s.startsWith('keel: '))
		.map((s) => JSON.parse(s.slice('keel: '.length)) as Record<string, unknown>);
}

/** a rebuild job with one step, stored as the job row the advance reads */
function seedRebuild(site: ServeDo) {
	probe(site);
	site.metaSet(
		STEP_JOB_KEY,
		JSON.stringify({ name: REBUILD_JOB, plan: [REBUILD_STEP], next: 0, startedAt: 0 })
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('an overrun discards its pending writes by resetting the object', () => {
	it(
		'calls ctx.abort on a SliceOverrun, and leaves the stored job as the slice start wrote it',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				delete vars(site)['KEEL_OVERRUN_ABORT'];
				const abort = vi.fn((_reason?: string) => {
					throw new Error('aborted');
				});
				const real = (site as unknown as { ctx: object }).ctx;
				Object.defineProperty(site, 'ctx', {
					configurable: true,
					value: new Proxy(real, {
						get(target, key) {
							if (key === 'abort') return abort;
							const v = (target as Record<string | symbol, unknown>)[key];
							return typeof v === 'function' ? v.bind(target) : v;
						}
					})
				});
				lose(
					site,
					(call) => call === 1,
					() => new SliceOverrun(9_000, 4_096)
				);
				const outcome = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				).catch((e: Error) => e.message);
				const row = JSON.parse(site.metaGet(STEP_JOB_KEY)!) as StepJob;
				return { outcome, calls: abort.mock.calls, row };
			});
			expect(got.outcome).toBe('aborted');
			expect(got.calls).toHaveLength(1);
			expect(String(got.calls[0]?.[0])).toContain('slice-overrun');
			expect((got.row.attempt as { overran?: boolean } | undefined)?.overran).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'does not abort when KEEL_OVERRUN_ABORT is 0',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const abort = vi.fn();
				const real = (site as unknown as { ctx: object }).ctx;
				Object.defineProperty(site, 'ctx', {
					configurable: true,
					value: new Proxy(real, {
						get(target, key) {
							if (key === 'abort') return abort;
							const v = (target as Record<string | symbol, unknown>)[key];
							return typeof v === 'function' ? v.bind(target) : v;
						}
					})
				});
				lose(
					site,
					(call) => call === 1,
					() => new SliceOverrun(9_000, 4_096)
				);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				return { first, calls: abort.mock.calls.length };
			});
			expect(got.first).toMatchObject({ state: 'more', why: 'lost' });
			expect(got.calls).toBe(0);
		},
		REQUEST_TIMEOUT
	);
});

describe('a marker keeps the counters a slice writes into it', () => {
	it(
		'stores the notes markAttempt is given beside the attempt before the slice dies',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				let stored: ContAttempt | undefined;
				const continued = async (
					_site: unknown,
					opts: {
						attempt: ContAttempt;
						markAttempt: (
							attempt: ContAttempt,
							phase?: SlicePhase,
							notes?: AttemptNotes
						) => Promise<void>;
					}
				) => {
					await opts.markAttempt(opts.attempt, 'run', {
						overran: true,
						evicted: 1024,
						rows: 7
					});
					stored = (JSON.parse(site.metaGet(STEP_JOB_KEY)!) as StepJob).attempt;
					throw new SliceStalled('run', 1);
				};
				await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP(),
					undefined,
					{ continued: continued as never }
				);
				return { stored };
			});
			expect(got.stored).toMatchObject({
				phase: 'run',
				overran: true,
				evicted: 1024,
				rows: 7
			});
		},
		REQUEST_TIMEOUT
	);
});

describe('a lost slice is retried, not abandoned', () => {
	it.each([
		['SliceInterpreterLost', () => new SliceInterpreterLost('injected')],
		['SliceStalled', () => new SliceStalled('boot', 12_000)],
		['SliceOverrun', () => new SliceOverrun(9_000, 4_096)],
		[
			'WebAssembly.RuntimeError',
			() => new WebAssembly.RuntimeError('null function or function signature mismatch')
		]
	])(
		'retries a first slice that threw %s, and the output equals the flat run',
		async (_name, make) => {
			const want = await control();
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const seen = lose(site, (call) => call === 1, make);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				const row = JSON.parse(site.metaGet(STEP_JOB_KEY)!) as StepJob;
				site.dropInterpreter();
				const ran = await drive(site, () => LOOP());
				return {
					first,
					row,
					ran,
					seen,
					digest: digestTables(site),
					totals: (site as unknown as { continuation?: { lost: number } }).continuation
				};
			});
			expect(got.first).toMatchObject({ state: 'more', why: 'lost' });
			expect(got.row.next).toBe(0);
			expect(got.row.plan).toEqual(['a']);
			expect(got.row.attempt).toBeDefined();
			// the marker goes down before the boot, so a slice that never booted is still lost
			expect((got.row.attempt as { phase?: string }).phase).toBe('boot');
			expect(got.ran.end.state).toBe('done');
			expect(got.ran.reply).toEqual(want.reply);
			expect(got.ran.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.seen.length).toBeGreaterThan(1);
			expect(got.seen.every(Boolean), 'a slice ran flat').toBe(true);
			expect(got.totals?.lost).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'retries a slice that lost its interpreter after a checkpoint, from that checkpoint',
		async () => {
			const want = await control();
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const seen = lose(
					site,
					onceWithCheckpoint(site),
					() => new SliceInterpreterLost('injected')
				);
				const rows: { why?: string; row: StepJob }[] = [];
				const ran = await drive(
					site,
					() => LOOP(),
					['a'],
					(o) => {
						rows.push({
							why: 'why' in o ? o.why : undefined,
							row: JSON.parse(site.metaGet(STEP_JOB_KEY)!) as StepJob
						});
					}
				);
				return { ran, rows, seen, digest: digestTables(site) };
			});
			const lost = got.rows.find((r) => r.why === 'lost');
			expect(lost, 'no slice was lost').toBeDefined();
			expect(lost!.row.cont).toBeDefined();
			expect(lost!.row.cont!.paged).toBeDefined();
			expect(lost!.row.next).toBe(0);
			expect(got.ran.end.state).toBe('done');
			expect(got.ran.reply).toEqual(want.reply);
			expect(got.ran.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.seen.every(Boolean), 'a slice ran flat').toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'restarts a killed flat compile on the paged interpreter instead of resuming its checkpoint',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ...PAGED, ELASTIC_TRIGGER: 'refusal' });
				const seen = lose(
					site,
					onceWithCheckpoint(site),
					() => new SliceInterpreterLost('injected')
				);
				const states: string[] = [];
				for (let i = 0; i < 80 && states.at(-1) !== 'done'; i++) {
					const outcome = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => LOOP(),
						undefined,
						{ kind: 'container' }
					);
					states.push(outcome.state);
					site.dropInterpreter();
				}
				return { states, seen };
			});
			expect(got.states.at(-1)).toBe('done');
			// flat up to and including the lost slice, paged on every one after it
			const first = got.seen.indexOf(true);
			expect(first, 'the compile never moved to the paged interpreter').toBeGreaterThan(0);
			expect(got.seen.slice(first).every(Boolean)).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends a job failed with slice-lost after six lost slices in a row, and never restarts a committed step',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const seen = lose(
					site,
					() => nextOf(site) >= 1,
					() => new SliceInterpreterLost('injected')
				);
				const ran = await drive(site, (step) => rec(step), ['a', 'b']);
				const stored = JSON.parse(site.metaGet(STEP_JOB_KEY) ?? 'null') as StepJob | null;
				return { ran, seen, stored, rows: rowsOf(site) };
			});
			const states = got.ran.outcomes.map((o) =>
				o.state === 'more' ? `more:${o.why}` : o.state
			);
			expect(states).toEqual([
				'more:memory',
				'more:lost',
				'more:lost',
				'more:lost',
				'more:lost',
				'more:lost',
				'more:lost',
				'failed'
			]);
			const nexts = got.ran.outcomes.map((o) => (o.state === 'busy' ? -1 : o.job.next));
			expect(
				nexts.every((n) => n === 1),
				`job.next moved: ${nexts}`
			).toBe(true);
			expect(got.ran.end).toMatchObject({ state: 'failed' });
			expect(got.stored?.failure?.reason).toBe('slice-lost');
			expect(got.rows).toEqual(['a']);
			expect(got.seen.every(Boolean), 'a slice ran flat').toBe(true);
		},
		REQUEST_TIMEOUT
	);
});

describe('the rebuild job on a lost or failed slice', () => {
	it(
		'answers 202 and keeps the job when a slice is lost',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				seedRebuild(site);
				lose(
					site,
					(call) => call === 1,
					() => new SliceInterpreterLost('injected')
				);
				const answer = await advanceRebuild(asSite(site));
				return {
					status: answer.status,
					why: answer.body['why'],
					open: answer.open,
					job: rebuildJob(asSite(site)) !== undefined,
					last: site.metaGet(REBUILD_LAST_KEY)
				};
			});
			expect(out).toEqual({ status: 202, why: 'lost', open: true, job: true, last: null });
		},
		REQUEST_TIMEOUT
	);

	it(
		'abandons the job on an error that is not a lost slice, and traces the reason',
		async () => {
			const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				seedRebuild(site);
				vars(site)['KEEL_TRACE'] = '1';
				lose(
					site,
					() => true,
					() => new Error('boom')
				);
				const answer = await advanceRebuild(asSite(site));
				delete vars(site)['KEEL_TRACE'];
				return {
					status: answer.status,
					job: rebuildJob(asSite(site)) !== undefined,
					last: JSON.parse(site.metaGet(REBUILD_LAST_KEY) ?? 'null') as Record<
						string,
						unknown
					>
				};
			});
			expect(out.status).toBe(500);
			expect(out.job).toBe(false);
			expect(out.last).toMatchObject({ state: 'failed', error: 'boom' });
			const abandoned = traces(spy).filter((t) => t['at'] === 'job-abandoned');
			expect(abandoned.map((t) => t['reason'])).toEqual(['failed: boom']);
		},
		REQUEST_TIMEOUT
	);
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Holds the attempt's own sync: the first sync that runs while the attempt row is stored returns a
 * promise the test releases, or rejects with `fail`. Every other sync is the real one.
 */
function attemptSync(site: ServeDo, fail?: Error) {
	const real = site.storage.sync.bind(site.storage);
	const held = {
		row: undefined as StepJob['attempt'],
		settled: false,
		release: () => {}
	};
	vi.spyOn(site.storage, 'sync').mockImplementation(() => {
		const raw = site.metaGet(STEP_JOB_KEY);
		const attempt = raw ? (JSON.parse(raw) as StepJob).attempt : undefined;
		if (!attempt || held.row) return real();
		held.row = attempt;
		if (fail) return Promise.reject(fail);
		return new Promise<void>((resolve) => {
			held.release = resolve;
		}).then(() => {
			held.settled = true;
		});
	});
	return held;
}

describe('the attempt row does not hold the slice start', () => {
	it('starts the slice while the attempt sync is pending, with the row already stored', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			probe(site);
			const held = attemptSync(site);
			const advance = advanceStepJob(
				asSite(site),
				'op',
				async () => ['a'],
				(s) => rec(s)
			);
			const early = await Promise.race([
				advance.then(() => 'finished' as const),
				delay(3_000).then(() => 'blocked' as const)
			]);
			const pending = !held.settled;
			held.release();
			const outcome = await advance;
			expect(early, 'the slice waited for the attempt sync').toBe('finished');
			expect(pending, 'the attempt sync resolved before the slice ended').toBe(true);
			expect(held.row, 'the attempt row was not stored at the sync').toMatchObject({ k: 1 });
			expect(outcome.state).toBe('done');
		});
	});

	it('does not throw out of the slice when the attempt sync rejects, and notes the error', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			probe(site);
			const noted = vi.spyOn(
				site as unknown as { noteError(where: string, e: unknown): void },
				'noteError'
			);
			attemptSync(site, new Error('disk full'));
			const outcome = await advanceStepJob(
				asSite(site),
				'op',
				async () => ['a'],
				(s) => rec(s)
			);
			await delay(0);
			expect(outcome.state).toBe('done');
			expect(noted.mock.calls[0]?.[0]).toBe('attempt-sync');
			expect(String(noted.mock.calls[0]?.[1])).toContain('disk full');
		});
	});
});

describe('an abandoned job releases the locks it held', () => {
	const DAY = 86_400;

	it('deletes a lock about to expire and keeps a persistent one', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			probe(site);
			const now = site.nowMs() / 1000;
			site.sql.exec(
				'CREATE TABLE IF NOT EXISTS semaphore (name TEXT PRIMARY KEY, value TEXT, expire REAL)'
			);
			site.sql.exec('DELETE FROM semaphore');
			site.sql.exec(
				"INSERT INTO semaphore (name, value, expire) VALUES ('short', 'x', ?)",
				now + 30
			);
			site.sql.exec(
				"INSERT INTO semaphore (name, value, expire) VALUES ('persistent', 'x', ?)",
				now + 10 * 365 * DAY
			);
			abandonStepJob(asSite(site), 'test');
			const left = site.sql
				.exec('SELECT name FROM semaphore ORDER BY name')
				.toArray()
				.map((r) => String(r['name']));
			expect(left).toEqual(['persistent']);
		});
	});

	it('abandons a job with no semaphore table without throwing', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			probe(site);
			site.sql.exec('DROP TABLE IF EXISTS semaphore');
			expect(() => abandonStepJob(asSite(site), 'test')).not.toThrow();
		});
	});
});

describe('the paged poll budget', () => {
	it(
		'sizes each paged slice from the frames the session holds, not the configured count',
		async () => {
			const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					...PAGED,
					ELASTIC_FRAMES: '800',
					KEEL_ONE_MEMORY: '1',
					ARENA_MIB: '80',
					KEEL_PAGED_BUDGET: '1',
					KEEL_TRACE: '1'
				});
				const ran = await drive(site, () => LOOP());
				return { ran };
			});
			const sized = traces(spy).filter((t) => t['at'] === 'paged-polls');
			expect(sized.length).toBeGreaterThan(0);
			const frames = (sized[0] as { frames: number }).frames;
			expect(frames, 'the session kept the configured frames').not.toBe(800);
			expect(pagedPollBudget(8000, frames)).not.toBe(pagedPollBudget(8000, 800));
			for (const t of sized) {
				expect(t['frames']).toBe(frames);
				expect(t['configured']).toBe(800);
				expect(t['polls']).toBe(pagedPollBudget(8000, frames));
			}
			const cuts = out.ran.outcomes.flatMap((o) =>
				o.state === 'more' && o.slice ? [o.slice] : []
			);
			expect(cuts.length).toBeGreaterThan(0);
			for (const slice of cuts) expect(slice.budget).toBe(pagedPollBudget(8000, frames));
		},
		REQUEST_TIMEOUT
	);
});

describe('the routes and the alarm on a held lease', () => {
	it(
		'answers 409 to an enable abandon while a slice holds the lease, and abandons once it is free',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site);
				site.metaSet(
					STEP_JOB_KEY,
					JSON.stringify({ name: 'ab_mod', plan: ['ab_mod'], next: 0, startedAt: 0 })
				);
				const before = site.metaGet(STEP_JOB_KEY);
				const url = new URL('https://do.local/__enable?module=ab_mod&abandon=1');
				const lease = acquireLease(leaseHost(site));
				const held = await enable(asSite(site), new Request(url), url);
				const heldBody = [held.status, await held.json()];
				const during = site.metaGet(STEP_JOB_KEY);
				releaseLease(leaseHost(site), lease!);
				const freed = await enable(asSite(site), new Request(url), url);
				return {
					leased: lease !== undefined,
					heldBody,
					unchanged: during === before,
					freed: [freed.status, await freed.json()],
					after: site.metaGet(STEP_JOB_KEY)
				};
			});
			expect(out.leased).toBe(true);
			expect(out.heldBody).toEqual([
				409,
				{ ok: false, error: 'a slice is running; try again' }
			]);
			expect(out.unchanged).toBe(true);
			expect(out.freed).toEqual([200, { ok: true, abandoned: true, job: 'ab_mod' }]);
			expect(out.after).toBeNull();
		},
		REQUEST_TIMEOUT
	);

	it(
		're-arms the rebuild alarm 500 ms out when the lease is busy',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				seedRebuild(site);
				vars(site)['REBUILD_STEPPED'] = '1';
				const setAlarm = vi.spyOn(site, 'setAlarmAt').mockImplementation(async () => {});
				vi.spyOn(site, 'nowMs').mockReturnValue(1_000);
				const lease = acquireLease(leaseHost(site));
				const end = await rebuildPhase({ site } as unknown as AlarmContext);
				releaseLease(leaseHost(site), lease!);
				return {
					busy: (end?.outcome as { rebuild?: { busy?: boolean } } | undefined)?.rebuild
						?.busy,
					calls: setAlarm.mock.calls.map((c) => c[0])
				};
			});
			expect(out.busy).toBe(true);
			expect(out.calls).toEqual([1_500]);
		},
		REQUEST_TIMEOUT
	);
});

describe('the container rebuild after a drop waits out a quiet window', () => {
	/** a site whose container is missing, with a drop recorded at 1 s and the clock at `now` */
	function dropped(site: ServeDo, now: number) {
		probe(site);
		vars(site)['REBUILD_STEPPED'] = '1';
		vars(site)['REBUILD_QUIET_MS'] = '20000';
		vi.spyOn(
			site as unknown as { containerMissing(): boolean },
			'containerMissing'
		).mockReturnValue(true);
		vi.spyOn(site, 'nowMs').mockReturnValue(1_000);
		markContainerDrop(asSite(site));
		vi.spyOn(site, 'nowMs').mockReturnValue(now);
		return vi.spyOn(site, 'setAlarmAt').mockImplementation(async () => {});
	}

	it(
		'an alarm inside the window starts no job and re-arms for the end of the window',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const setAlarm = dropped(site, 5_000);
				const end = await rebuildPhase({ site } as unknown as AlarmContext);
				return {
					job: rebuildJob(asSite(site)) !== undefined,
					outcome: end?.outcome,
					calls: setAlarm.mock.calls.map((c) => c[0])
				};
			});
			expect(out.job).toBe(false);
			expect(out.outcome).toEqual({ rebuild: { deferred: true, until: 21_000 } });
			expect(out.calls).toEqual([21_000]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a drop inside the window moves the window out, and the alarm still starts nothing',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				const setAlarm = dropped(site, 15_000);
				markContainerDrop(asSite(site));
				vi.spyOn(site, 'nowMs').mockReturnValue(21_000);
				const end = await rebuildPhase({ site } as unknown as AlarmContext);
				return {
					job: rebuildJob(asSite(site)) !== undefined,
					outcome: end?.outcome,
					calls: setAlarm.mock.calls.map((c) => c[0])
				};
			});
			expect(out.job).toBe(false);
			expect(out.outcome).toEqual({ rebuild: { deferred: true, until: 35_000 } });
			expect(out.calls).toEqual([35_000]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'an alarm after the window starts one job',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				dropped(site, 21_000);
				const end = await rebuildPhase({ site } as unknown as AlarmContext);
				return {
					deferred: (end?.outcome as { rebuild?: { deferred?: boolean } } | undefined)
						?.rebuild?.deferred,
					started:
						rebuildJob(asSite(site)) !== undefined ||
						site.metaGet(REBUILD_LAST_KEY) !== null
				};
			});
			expect(out.deferred).toBeUndefined();
			expect(out.started).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a request that needs the container starts the job at once, inside the window',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				dropped(site, 5_000);
				markProvisioned(site);
				// a bare path is not the render route; the render is `/__serve`
				const answer = await site.fetch(
					new Request('https://do.local/__serve?path=/&edge=0')
				);
				return {
					status: answer.status,
					body: (await answer.text()).slice(0, 300),
					job: rebuildJob(asSite(site)) !== undefined
				};
			});
			expect(out.job, `status ${out.status}: ${out.body}`).toBe(true);
			expect(out.status).toBe(503);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a deferred rebuild leaves /__modify answering, with no job stored',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				dropped(site, 5_000);
				await rebuildPhase({ site } as unknown as AlarmContext);
				const url = new URL('https://do.local/__modify?action=status');
				const modify = site as unknown as {
					handleModify(u: URL, r: Request): Promise<Response>;
				};
				const answer = await modify.handleModify(url, new Request(url));
				return { status: answer.status, job: rebuildJob(asSite(site)) !== undefined };
			});
			expect(out.job).toBe(false);
			expect(out.status).toBe(200);
		},
		REQUEST_TIMEOUT
	);
});
