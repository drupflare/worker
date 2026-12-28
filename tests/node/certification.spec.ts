import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
	addDays,
	appendRecords,
	certificationState,
	freeLimitCause,
	HISTORY_PER_FIXTURE,
	rowsFor,
	standingOf,
	statusFile,
	type CertRecord,
	type Standing
} from '../../scripts/e2e/certification';
import {
	certifyLaneArgs,
	certifyVars,
	certName,
	cpuLimitProblem,
	isRecord,
	meterReading,
	nativeFixtureOf,
	ownedBy,
	reachedDeployed,
	selectDay,
	setAsideDeployed,
	triggerOf,
	unreached
} from '../../scripts/e2e/certify';
import {
	failuresOf,
	MARKER,
	mergeFailureComment,
	notifyFailures,
	pickOldest,
	type Comment,
	type CommentApi
} from '../../scripts/e2e/certify-notify';
import { loadCorpus } from '../../scripts/e2e/corpus/cms-driver';
import {
	rotationPeriodDays,
	runCost,
	runsPerDay,
	type RotationConfig
} from '../../scripts/e2e/rotation';
import {
	githubCommitDate,
	parseUpstream,
	resolveHeads,
	shaEnv,
	type Upstream
} from '../../scripts/e2e/upstream';

const ROOT = join(import.meta.dirname, '../..');
const ROWS = ['install', 'file rw', 'queue cron'];
const SHA = 'a'.repeat(40);

const record = (date: string, over: Partial<CertRecord> = {}): CertRecord => ({
	cms: 'drupal',
	fixture: 'alpha',
	sha: SHA,
	release: 'v1',
	plan: 'free',
	rows: Object.fromEntries(ROWS.map((r) => [r, { state: 'inline' }])),
	date,
	trigger: 'schedule',
	run: `github:${date}`,
	...over
});

const failing = (date: string, row = 'file rw', over: Partial<CertRecord> = {}) =>
	record(date, {
		rows: {
			install: { state: 'inline' },
			'file rw': { state: row === 'file rw' ? 'unsupported' : 'inline' },
			'queue cron': { state: row === 'queue cron' ? 'unknown' : 'inline' }
		},
		...over
	});

const judge = (history: CertRecord[], now: string, intervalDays = 7) =>
	certificationState(history, { fixture: 'alpha', rows: ROWS, now, intervalDays });

/** the fixtures a day picks, in first-run order, without the spare-slot repeats */
const picks = (day: { include: { fixture: string }[] }) => [
	...new Set(day.include.map((e) => e.fixture))
];

const heads = (ids: string[], head = SHA): Record<string, Upstream> =>
	Object.fromEntries(ids.map((id) => [id, { head }]));

describe('the Certified rule', () => {
	const run = (d: string) => record(d);
	const three = [run('2026-12-01'), run('2026-12-02'), run('2026-12-03')];

	it('has no state for a fixture with no run, and counts a run at another commit', () => {
		expect(judge([], '2026-12-01').state).toBe('none');
		expect(judge([record('2026-12-01', { sha: 'b'.repeat(40) })], '2026-12-01').state).toBe(
			'deployed'
		);
	});

	it('earns Certified from three passing runs at three different commits', () => {
		const shas = ['b', 'c', 'd'].map((c) => c.repeat(40));
		const runs = ['2026-12-01', '2026-12-02', '2026-12-03'].map((d, i) =>
			record(d, { sha: shas[i] })
		);
		expect(judge(runs, '2026-12-03')).toMatchObject({
			state: 'certified',
			streak: 3,
			sha: shas[2],
			last_certified_by: shas[2],
			last_certified_date: '2026-12-03'
		});
	});

	it('moves from none to deployed on the first pass and to certified on the third in a row', () => {
		expect(judge(three.slice(0, 1), '2026-12-01')).toMatchObject({
			state: 'deployed',
			streak: 1
		});
		expect(judge(three.slice(0, 2), '2026-12-02')).toMatchObject({
			state: 'deployed',
			streak: 2
		});
		expect(judge(three, '2026-12-03')).toMatchObject({
			state: 'certified',
			streak: 3,
			date: '2026-12-03',
			release: 'v1',
			plan: 'free',
			expires: '2026-12-03'
		});
	});

	it('does not count passes with a failure between them', () => {
		const history = [
			run('2026-12-01'),
			run('2026-12-02'),
			failing('2026-12-03'),
			run('2026-12-04'),
			run('2026-12-05')
		];
		expect(judge(history, '2026-12-05')).toMatchObject({ state: 'deployed', streak: 2 });
	});

	it('replays runs of one day in the order they finished, whatever order they arrive in', () => {
		const at = (time: string) => ({ at: `2026-12-01T${time}Z` });
		const day = [
			record('2026-12-01', at('01:00:00.000')),
			failing('2026-12-01', 'file rw', at('02:00:00.000')),
			record('2026-12-01', at('03:00:00.000')),
			record('2026-12-01', at('04:00:00.000')),
			record('2026-12-01', at('05:00:00.000'))
		];
		const shuffled = [day[3]!, day[0]!, day[4]!, day[1]!, day[2]!];
		const kept = appendRecords([], shuffled);
		expect(judge(kept, '2026-12-01')).toMatchObject({ state: 'certified', streak: 3 });
		expect(judge(shuffled, '2026-12-01')).toMatchObject({ state: 'certified', streak: 3 });
		const lastFails = [
			...day.slice(0, 1),
			day[2]!,
			day[3]!,
			failing('2026-12-01', 'file rw', at('06:00:00.000'))
		];
		expect(judge(appendRecords([], lastFails.reverse()), '2026-12-01')).toMatchObject({
			state: 'deployed',
			streak: 0
		});
	});

	it('shows deployed after one failed run and is certified again after the next pass', () => {
		const history = [...three, failing('2026-12-04')];
		expect(judge(history, '2026-12-04')).toMatchObject({
			state: 'deployed',
			streak: 0,
			failing: ['file rw']
		});
		// three of the newest four passed and the newest one did
		expect(judge([...history, run('2026-12-05')], '2026-12-05')).toMatchObject({
			state: 'certified',
			streak: 1
		});
	});

	it('needs two passes after a second failure close to the first', () => {
		const history = [...three, failing('2026-12-04'), run('2026-12-05')];
		expect(judge(history, '2026-12-05').state).toBe('certified');
		// the window is now pass, failure, pass: two of three passes and one more pass to come
		const second = [...history, failing('2026-12-06', 'queue cron')];
		expect(judge(second, '2026-12-06').state).toBe('deployed');
		expect(judge([...second, run('2026-12-07')], '2026-12-07').state).toBe('deployed');
		expect(judge([...second, run('2026-12-07'), run('2026-12-08')], '2026-12-08').state).toBe(
			'certified'
		);
	});

	it('is not certified by a window with two failures, whatever row they were on', () => {
		const history = [...three, failing('2026-12-10'), failing('2026-12-12', 'queue cron')];
		expect(judge(history, '2026-12-12').state).toBe('deployed');
		const sameRow = [...three, failing('2026-12-10'), run('2026-12-11'), failing('2026-12-12')];
		expect(judge([...sameRow, run('2026-12-13')], '2026-12-13').state).toBe('deployed');
	});

	it('never earns it from three of four, only from three in a row', () => {
		const history = [
			run('2026-12-01'),
			failing('2026-12-02'),
			run('2026-12-03'),
			run('2026-12-04')
		];
		expect(judge(history, '2026-12-04')).toMatchObject({ state: 'deployed', streak: 2 });
	});

	it('does not lapse by age, so a commit certified once stays certified until a run fails', () => {
		expect(judge(three, '2027-06-01')).toMatchObject({
			state: 'certified',
			expires: '2026-12-03'
		});
		expect(judge([...three, failing('2027-06-02')], '2027-06-02').state).toBe('deployed');
	});

	it('counts a row the run did not record as failing', () => {
		const partial = record('2026-12-15', { rows: { install: { state: 'inline' } } });
		expect(judge([partial], '2026-12-15').failing).toEqual(['file rw', 'queue cron']);
	});

	it('counts parked and degraded rows as passing, and unknown as not', () => {
		const mixed = record('2026-12-15', {
			rows: {
				install: { state: 'parked' },
				'file rw': { state: 'degraded' },
				'queue cron': { state: 'unknown' }
			}
		});
		expect(judge([mixed], '2026-12-15').failing).toEqual(['queue cron']);
	});

	it('carries the anachron version of the latest run', () => {
		expect(judge([record('2026-12-01', { anachron: 'd0bc4a5' })], '2026-12-01').anachron).toBe(
			'd0bc4a5'
		);
	});
});

describe('the plan a fixture is certified on', () => {
	it('does not count a pass on paid toward free, and reports the plan it certified on', () => {
		const paid = ['2026-12-01', '2026-12-08', '2026-12-15'].map((d) =>
			record(d, { plan: 'paid' })
		);
		const mixed = [
			record('2026-12-01'),
			record('2026-12-08', { plan: 'paid' }),
			record('2026-12-15')
		];
		expect(judge(paid, '2026-12-15')).toMatchObject({ state: 'certified', plan: 'paid' });
		expect(judge(mixed, '2026-12-15')).toMatchObject({
			state: 'deployed',
			plan: 'free',
			streak: 2
		});
	});

	it('prefers free when both plans qualify', () => {
		const days = ['2026-12-01', '2026-12-08', '2026-12-15'];
		const both = days.flatMap((d) => [record(d), record(d, { plan: 'paid' })]);
		expect(judge(both, '2026-12-15')).toMatchObject({ state: 'certified', plan: 'free' });
	});

	it('keeps a paid certification when the free runs fail on CPU', () => {
		const days = ['2026-12-01', '2026-12-08', '2026-12-15'];
		const history = [
			...days.map((d) => record(d, { plan: 'paid' })),
			failing('2026-12-15', 'file rw', { plan: 'free' })
		];
		expect(judge(history, '2026-12-15')).toMatchObject({ state: 'certified', plan: 'paid' });
	});
});

describe('manual and scheduled histories', () => {
	it('judges three manual runs and three scheduled runs by the same function', () => {
		const days = ['2026-12-01', '2026-12-08', '2026-12-15'];
		const manual = days.map((d) => record(d, { trigger: 'dispatch', at: `${d}T10:00:00Z` }));
		const scheduled = days.map((d) => record(d, { trigger: 'schedule', at: `${d}T06:17:00Z` }));
		expect(judge(manual, '2026-12-15')).toMatchObject({
			state: 'certified',
			source: 'manual',
			at: '2026-12-15T10:00:00Z'
		});
		expect(judge(scheduled, '2026-12-15')).toMatchObject({
			state: 'certified',
			source: 'scheduled',
			at: '2026-12-15T06:17:00Z'
		});
	});

	it('lets scheduled runs maintain a history three manual runs started', () => {
		const history = [
			record('2026-12-01', { trigger: 'dispatch' }),
			record('2026-12-02', { trigger: 'dispatch' }),
			record('2026-12-03', { trigger: 'dispatch' }),
			record('2026-12-10', { trigger: 'schedule' })
		];
		expect(judge(history, '2026-12-10')).toMatchObject({
			state: 'certified',
			source: 'scheduled'
		});
	});
});

describe('the history and the status file', () => {
	it('keeps the newest records per fixture', () => {
		const old = Array.from({ length: HISTORY_PER_FIXTURE }, (_, i) =>
			record(addDays('2026-01-01', i))
		);
		const kept = appendRecords(old, [
			record('2026-12-01'),
			record('2026-12-02', { fixture: 'b' })
		]);
		expect(kept.filter((r) => r.fixture === 'alpha')).toHaveLength(HISTORY_PER_FIXTURE);
		expect(kept.some((r) => r.date === '2026-01-01')).toBe(false);
		expect(kept.some((r) => r.fixture === 'b')).toBe(true);
	});

	it('lists a status for each pinned fixture that has a record', () => {
		const corpus = {
			rows: ROWS,
			repos: [
				{ id: 'alpha', sha: SHA },
				{ id: 'b', sha: 'd'.repeat(40) }
			]
		};
		const file = statusFile([record('2026-12-01')], corpus, '2026-12-01', 7);
		expect(Object.keys(file.fixtures)).toEqual(['alpha']);
		expect(file).toMatchObject({ generated: '2026-12-01', intervalDays: 7 });
	});
});

describe('a row a fixture cannot verify', () => {
	const exempt = { 'queue cron': 'the codebase has no queue to drive' };
	const own = rowsFor(ROWS, { not_verifiable: exempt });
	const noQueue = (date: string, over: Partial<CertRecord> = {}) =>
		record(date, {
			rows: { install: { state: 'inline' }, 'file rw': { state: 'inline' } },
			...over
		});
	const dates = ['2026-12-01', '2026-12-02', '2026-12-03'];
	const judgeOn = (history: CertRecord[], rows: string[], now: string) =>
		certificationState(history, { fixture: 'alpha', rows, now, intervalDays: 7 });

	it('is certified on its own list when the exempt row is absent from every run', () => {
		const history = dates.map((d) => noQueue(d));
		expect(judgeOn(history, own, '2026-12-03')).toMatchObject({
			state: 'certified',
			streak: 3,
			failing: []
		});
	});

	it('is not certified against the full list, which counts the absent row as failing', () => {
		const history = dates.map((d) => noQueue(d));
		expect(judgeOn(history, ROWS, '2026-12-03')).toMatchObject({
			state: 'none',
			failing: ['queue cron']
		});
	});

	it('ignores the exempt row when an old record still carries it as failing', () => {
		const history = dates.map((d) =>
			noQueue(d, {
				rows: {
					install: { state: 'inline' },
					'file rw': { state: 'inline' },
					'queue cron': { state: 'unsupported' }
				}
			})
		);
		expect(judgeOn(history, own, '2026-12-03')).toMatchObject({
			state: 'certified',
			failing: []
		});
	});

	it('gives the fixture its own list in the status file', () => {
		const corpus = { rows: ROWS, repos: [{ id: 'alpha', sha: SHA, not_verifiable: exempt }] };
		const history = dates.map((d) => noQueue(d));
		expect(statusFile(history, corpus, '2026-12-03', 7).fixtures.alpha).toMatchObject({
			state: 'certified',
			failing: []
		});
		const plain = { rows: ROWS, repos: [{ id: 'alpha', sha: SHA }] };
		expect(statusFile(history, plain, '2026-12-03', 7).fixtures.alpha).toMatchObject({
			state: 'none',
			failing: ['queue cron']
		});
	});
});

describe('a fixture that adds rows of its own', () => {
	it('is judged on the corpus list plus its own rows, minus its exemptions', () => {
		const got = rowsFor(['install', 'update', 'file rw'], {
			rows: ['baked claim', 'file rw'],
			not_verifiable: { update: 'no update to run' }
		});
		expect(got).toEqual(['install', 'file rw', 'baked claim']);
	});
});

describe('the certify driver helpers', () => {
	it('names the throwaway so teardown accepts it and the name stays short', () => {
		expect(certName('simple_oauth_21')).toBe('cfw-e2e-cert-simple-oauth-21');
		expect(certName('x'.repeat(80)).length).toBeLessThanOrEqual(54);
		expect(certName('Farmos')).toMatch(/^cfw-e2e-/);
		// teardown deletes by prefix, so a second run's name must not extend the first's
		expect(certName('farmos', 2)).toBe('cfw-e2e-cert-r2-farmos');
		expect(certName('farmos', 2).startsWith(certName('farmos'))).toBe(false);
		expect(certName('farmos', 1)).toBe(certName('farmos'));
	});

	it('counts only a scheduled workflow run as scheduled', () => {
		expect(triggerOf({ GITHUB_EVENT_NAME: 'schedule' })).toBe('schedule');
		expect(triggerOf({ GITHUB_EVENT_NAME: 'workflow_dispatch' })).toBe('dispatch');
		expect(triggerOf({})).toBe('dispatch');
	});

	it('records every row unknown, with the reason, for a run that never started', () => {
		expect(unreached(ROWS, 'no deploy')).toEqual({
			install: { state: 'unknown', note: 'no deploy' },
			'file rw': { state: 'unknown', note: 'no deploy' },
			'queue cron': { state: 'unknown', note: 'no deploy' }
		});
	});
});

describe('the residue check', () => {
	it('counts only entries named for this throwaway, so a sibling job is not residue', () => {
		const inv = {
			workers: ['cfw-e2e-cert-a', 'cfw-e2e-cert-b'],
			durableObjects: ['id1 cfw-e2e-cert-a_SiteDO', 'id2 cfw-e2e-cert-b_SiteDO'],
			kv: ['k1 other'],
			d1: ['d1 cfw-e2e-cert-a-fleet']
		};
		expect(ownedBy(inv, 'cfw-e2e-cert-a')).toEqual({
			workers: ['cfw-e2e-cert-a'],
			durableObjects: ['id1 cfw-e2e-cert-a_SiteDO'],
			kv: [],
			d1: ['d1 cfw-e2e-cert-a-fleet']
		});
	});
});

describe('choosing the day', () => {
	const cfg = {
		rowsPerDay: 100_000,
		reserve: 0.3,
		margin: 1,
		baseRows: 10_000,
		defaultDelivery: 0,
		delivery: {},
		fixtures: ['alpha', 'big', 'cheap'],
		profileFixtures: ['big'],
		paidFixtures: ['big']
	};

	it('leaves a paid fixture out unless paid runs are on, and tags the plan and timeout', () => {
		const off = selectDay(cfg, [], ROWS, heads(cfg.fixtures));
		expect(picks(off)).toEqual(['alpha', 'cheap']);
		const on = selectDay(cfg, [], ROWS, heads(cfg.fixtures), true);
		expect(on.include.find((e) => e.fixture === 'big')).toEqual({
			fixture: 'big',
			run: 1,
			sha: SHA,
			timeout: 150,
			plan: 'paid',
			fallback: false,
			anachron: false
		});
		expect(off.include.every((e) => e.plan === 'free' && e.timeout === 90)).toBe(true);
		expect(off.include.every((e) => !e.fallback)).toBe(true);
	});

	it('lets a free fixture fall back to paid when paid is on, and doubles its time for the second run', () => {
		const on = selectDay(cfg, [], ROWS, heads(cfg.fixtures), true);
		const free = on.include.filter((e) => e.plan === 'free');
		expect(free.length).toBeGreaterThan(0);
		expect(free.every((e) => e.fallback && e.timeout === 180)).toBe(true);
	});

	it('marks the fixtures that run with the anachron arm', () => {
		const day = selectDay(
			{ ...cfg, anachronFixtures: ['alpha'] },
			[],
			ROWS,
			heads(cfg.fixtures)
		);
		expect(day.include.find((e) => e.fixture === 'alpha')?.anachron).toBe(true);
		expect(day.include.find((e) => e.fixture === 'cheap')?.anachron).toBe(false);
	});

	it('prices a fixture at the rows its recent runs wrote, not the model', () => {
		const wrote = (date: string, rows: number): CertRecord => ({
			...record(date, { fixture: 'alpha' }),
			meters: { rowsToday: rows } as CertRecord['meters']
		});
		const history = [
			wrote('2026-12-10', 90_000),
			wrote('2026-12-11', 90_000),
			record('2026-12-01', { fixture: 'cheap' })
		];
		const day = selectDay({ ...cfg, rowsPerDay: 100_000 }, history, ROWS, heads(cfg.fixtures));
		expect(picks(day)).toEqual(['cheap']);
		const modelOnly = selectDay(
			cfg,
			[record('2026-12-01', { fixture: 'cheap' })],
			ROWS,
			heads(cfg.fixtures)
		);
		expect(picks(modelOnly)).toEqual(['alpha', 'cheap']);
	});

	it('puts the fixture run least recently first, and a failed one before it', () => {
		const history = [
			record('2026-12-01', { fixture: 'alpha' }),
			failing('2026-12-09', 'file rw', { fixture: 'cheap' })
		];
		expect(
			selectDay({ ...cfg, rowsPerDay: 20_000 }, history, ROWS, heads(cfg.fixtures)).include[0]
				?.fixture
		).toBe('cheap');
	});
});

describe('a fixture that keeps failing', () => {
	const cfg = {
		rowsPerDay: 100_000,
		reserve: 0.3,
		margin: 1,
		baseRows: 10_000,
		defaultDelivery: 0,
		delivery: {},
		fixtures: ['alpha', 'beta', 'gamma', 'delta'],
		profileFixtures: []
	};

	it('is retried the day after its first failure and rotates after its second', () => {
		const once = [
			record('2026-12-01', { fixture: 'alpha' }),
			failing('2026-12-02', 'file rw', { fixture: 'beta', at: '2026-12-02T01:00:00Z' }),
			record('2026-12-03', { fixture: 'gamma' }),
			record('2026-12-04', { fixture: 'delta' })
		];
		const ids = cfg.fixtures;
		expect(selectDay(cfg, once, ROWS, heads(ids)).include[0]?.fixture).toBe('beta');
		const twice = [
			...once,
			failing('2026-12-01', 'file rw', { fixture: 'beta', at: '2026-12-01T12:00:00Z' })
		];
		expect(picks(selectDay(cfg, twice, ROWS, heads(ids))).slice(0, 2)).toEqual([
			'alpha',
			'beta'
		]);
	});

	it('counts the failures since its last pass, newest first, whatever order the history is in', () => {
		const history = [
			failing('2026-12-03', 'file rw', { fixture: 'alpha', at: '2026-12-03T00:00:00Z' }),
			record('2026-12-01', { fixture: 'alpha', at: '2026-12-01T00:00:00Z' }),
			failing('2026-12-02', 'file rw', { fixture: 'alpha', at: '2026-12-02T00:00:00Z' })
		];
		const others = ['beta', 'gamma', 'delta'].map((f) => record('2026-11-20', { fixture: f }));
		const day = selectDay(cfg, [...history, ...others], ROWS, heads(cfg.fixtures));
		expect(picks(day).at(-1)).toBe('alpha');
	});
});

describe('the free plan limit a failing run hit', () => {
	const noted = (note: string, over: Partial<CertRecord> = {}) =>
		failing('2026-12-01', 'file rw', {
			rows: {
				install: { state: 'inline' },
				'file rw': { state: 'unsupported', note },
				'queue cron': { state: 'inline' }
			},
			...over
		});

	it('names a subrequest limit, so the fixture runs again on paid', () => {
		expect(
			freeLimitCause(noted('Too many subrequests by single Worker invocation.'), ROWS)
		).toBe('subrequest-limit');
	});

	it('names a CPU limit and a site the daily row quota made read-only', () => {
		expect(freeLimitCause(noted('Worker exceeded CPU time limit'), ROWS)).toBe('time-limit');
		expect(
			freeLimitCause(noted('this site is read-only until its daily quota resets'), ROWS)
		).toBe('daily-quota');
		expect(
			freeLimitCause(
				noted('the login answered 503', { meters: { rowsToday: 104_000 } }),
				ROWS
			)
		).toBe('daily-quota');
	});

	it('does not call a memory kill a free limit, since paid has the same isolate memory', () => {
		expect(
			freeLimitCause(noted('the isolate exceeded its memory limit'), ROWS)
		).toBeUndefined();
		expect(freeLimitCause(noted('the object was reset'), ROWS)).toBeUndefined();
	});

	it('names nothing for a passing run, a paid run or a failure with no limit in it', () => {
		expect(freeLimitCause(record('2026-12-01'), ROWS)).toBeUndefined();
		expect(
			freeLimitCause(noted('Too many subrequests', { plan: 'paid' }), ROWS)
		).toBeUndefined();
		expect(freeLimitCause(noted('the form answered 500'), ROWS)).toBeUndefined();
	});
});

describe('the aggregate over a plan folder', () => {
	it('reads a record in a subfolder and skips the enables file beside it', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cert-agg-'));
		mkdirSync(join(dir, 'recs', 'paid'), { recursive: true });
		const corpus = parse(readFileSync(join(ROOT, 'config/corpus.yml'), 'utf8')) as {
			repos: { id: string; sha: string }[];
		};
		const repo = corpus.repos[0]!;
		const rec = { ...record('2026-12-01'), fixture: repo.id, sha: repo.sha };
		writeFileSync(join(dir, 'recs', `${repo.id}.json`), JSON.stringify(rec));
		writeFileSync(
			join(dir, 'recs', 'paid', `${repo.id}.json`),
			JSON.stringify({ ...rec, plan: 'paid' })
		);
		writeFileSync(join(dir, 'recs', `${repo.id}.enables.json`), JSON.stringify({ steps: [] }));
		const run = spawnSync(
			'bun',
			[
				join(ROOT, 'scripts/e2e/certify.ts'),
				'--aggregate',
				`--records=${join(dir, 'recs')}`,
				`--history=${join(dir, 'h.json')}`,
				`--status=${join(dir, 's.json')}`
			],
			{ encoding: 'utf8' }
		);
		expect(run.stdout).toContain('2 records added');
		const history = JSON.parse(readFileSync(join(dir, 'h.json'), 'utf8')) as CertRecord[];
		expect(history.map((r) => r.plan).sort()).toEqual(['free', 'paid']);
	});
});

describe('the files folded into the history', () => {
	it('accepts a run record and refuses the other files a run leaves beside it', () => {
		expect(isRecord(record('2026-12-01'))).toBe(true);
		expect(isRecord({ steps: [], replies: [] })).toBe(false);
		expect(isRecord(null)).toBe(false);
		expect(isRecord({ fixture: 'alpha' })).toBe(false);
	});
});

describe('the registered pool', () => {
	const cfg = parse(
		readFileSync(join(import.meta.dirname, '../../config/corpus-certify.yml'), 'utf8')
	) as RotationConfig & {
		fixtures: string[];
	};

	it('holds only fixtures that earned Certified in a local pass, six in all', () => {
		expect(cfg.fixtures).toHaveLength(6);
		expect(cfg.fixtures).toContain('simple_oauth_21');
		expect(cfg.fixtures).toContain('lagoon_cachebackend');
	});

	it('runs four a day over a day and a half rotation at that size', () => {
		expect(runsPerDay(cfg.fixtures.length)).toBe(4);
		expect(rotationPeriodDays(cfg.fixtures.length)).toBe(1.5);
	});

	it('prices simple_oauth_21 at the 20,420 rows its first free run measured', () => {
		const raw = cfg.baseRows + (cfg.delivery['simple_oauth_21'] ?? cfg.defaultDelivery);
		expect(raw).toBe(20_420);
		expect(runCost(cfg, 'simple_oauth_21')).toBe(Math.ceil(20_420 * cfg.margin));
	});
});

describe('the deployed CPU ceiling check', () => {
	it('passes when no raised ceiling was asked for, whatever is deployed', () => {
		expect(cpuLimitProblem(0, undefined)).toBeUndefined();
		expect(cpuLimitProblem(0, 30_000)).toBeUndefined();
	});

	it('passes when the deployed ceiling is the one asked for', () => {
		expect(cpuLimitProblem(300_000, 300_000)).toBeUndefined();
	});

	it('stops a run whose raised ceiling was not applied, naming both figures', () => {
		expect(cpuLimitProblem(300_000, undefined)).toBe(
			'a CPU ceiling of 300000 ms was asked for and the deployed script holds the default'
		);
		expect(cpuLimitProblem(300_000, 30_000)).toContain('holds 30000');
	});
});

describe('whose database a run lands', () => {
	it('is the database of the base distribution for a sub-project, and its own otherwise', () => {
		expect(nativeFixtureOf({ id: 'activity_finder', base: 'yusaopeny' })).toBe('yusaopeny');
		expect(nativeFixtureOf({ id: 'farmos' })).toBe('farmos');
	});
});

describe('the meters read before teardown', () => {
	it('keeps the day rows and, when the governor acted, its counts and last refusal', () => {
		expect(meterReading({ rowsToday: 10 })).toEqual({ rowsToday: 10 });
		expect(meterReading({ rowsToday: 10, growthRefusals: 0, governedRuns: 0 })).toEqual({
			rowsToday: 10
		});
		const last = { at: 5, fromBytes: 1, toBytes: 2, capBytes: 3 };
		expect(
			meterReading({ rowsToday: 10, growthRefusals: 2, governedRuns: 4, lastGoverned: last })
		).toEqual({ rowsToday: 10, growth: { refusals: 2, governedRuns: 4, lastGoverned: last } });
	});

	it('keeps the durable refusal log and the isolate bytes as read', () => {
		const log = [{ at: 1, from_bytes: 2, to_bytes: 3, cap_bytes: 4, route: '/x' }];
		const out = meterReading({
			rowsToday: 1,
			growthRefusalLog: log,
			isolateBytes: { total: 7 }
		});
		expect(out).toEqual({ rowsToday: 1, growthRefusalLog: log, isolateBytes: { total: 7 } });
		expect(meterReading({ rowsToday: 1, growthRefusalLog: [] })).toEqual({ rowsToday: 1 });
		expect(meterReading({ rowsToday: 1, freshFirst: { count: 2, last: null } })).toEqual({
			rowsToday: 1,
			freshFirst: { count: 2, last: null }
		});
	});

	it('reads nothing from an answer with no day rows', () => {
		expect(meterReading({})).toBeUndefined();
	});
});

describe('a diagnostic run', () => {
	it('never counts toward Certified, whatever it recorded', () => {
		const three = ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) =>
			record(d, { experiment: 'ff4-always' })
		);
		expect(judge(three, '2026-12-03').state).toBe('none');
		const mixed = [
			record('2026-12-01'),
			record('2026-12-02'),
			record('2026-12-03', { experiment: 'x' })
		];
		expect(judge(mixed, '2026-12-03')).toMatchObject({ state: 'deployed', streak: 2 });
	});
});

const NEW = 'c'.repeat(40);
const corpusOf = { rows: ROWS, repos: [{ id: 'alpha', sha: SHA }] };
const upAt = (head: string, over: Partial<Upstream> = {}): Record<string, Upstream> => ({
	alpha: { head, ...over }
});
const three = ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) => record(d));

describe('the status at upstream HEAD', () => {
	it('names the certified commit and its tag when HEAD is certified', () => {
		const status = statusFile(
			three,
			corpusOf,
			'2026-12-04',
			7,
			upAt(SHA, { branch: 'main', tag: 'v1.0.0', tag_commit: 'd'.repeat(40) })
		);
		expect(status.fixtures.alpha).toMatchObject({
			state: 'certified',
			head: SHA,
			branch: 'main',
			tag: 'v1.0.0',
			tag_commit: 'd'.repeat(40),
			last_certified_by: SHA,
			last_certified_date: '2026-12-03'
		});
	});

	it('stays certified when a newer commit has no run, and names the commit that last passed', () => {
		const status = statusFile(three, corpusOf, '2026-12-04', 7, upAt(NEW));
		expect(status.fixtures.alpha).toMatchObject({
			state: 'certified',
			sha: SHA,
			head: NEW,
			last_certified_by: SHA,
			last_certified_date: '2026-12-03'
		});
	});

	it('keeps Certified across a new commit that passes, and names that commit', () => {
		const history = [...three, record('2026-12-04', { sha: NEW })];
		expect(
			statusFile(history, corpusOf, '2026-12-04', 7, upAt(NEW)).fixtures.alpha
		).toMatchObject({
			state: 'certified',
			streak: 4,
			head: NEW,
			last_certified_by: NEW
		});
	});

	it('goes deployed when the newest run at a new commit fails', () => {
		const history = [...three, failing('2026-12-04', 'file rw', { sha: NEW })];
		expect(
			statusFile(history, corpusOf, '2026-12-04', 7, upAt(NEW)).fixtures.alpha
		).toMatchObject({
			state: 'deployed',
			head: NEW,
			last_certified_by: SHA
		});
	});

	it('names the newer certified commit over an older one', () => {
		const later = ['2026-12-08', '2026-12-09', '2026-12-10'].map((d) =>
			record(d, { sha: NEW })
		);
		const status = statusFile(
			[...three, ...later],
			corpusOf,
			'2026-12-10',
			7,
			upAt('e'.repeat(40))
		);
		expect(status.fixtures.alpha).toMatchObject({
			state: 'certified',
			last_certified_by: NEW,
			last_certified_date: '2026-12-10'
		});
	});

	it('names no certified commit for a fixture that never earned it', () => {
		const passed = statusFile(
			[record('2026-12-01', { sha: NEW })],
			corpusOf,
			'2026-12-01',
			7,
			upAt(NEW)
		);
		expect(passed.fixtures.alpha).toMatchObject({ state: 'deployed', head: NEW });
		expect(passed.fixtures.alpha).not.toHaveProperty('last_certified_by');
		const none = statusFile([failing('2026-12-01')], corpusOf, '2026-12-01', 7, upAt(NEW));
		expect(none.fixtures.alpha).toMatchObject({ state: 'none', head: NEW });
		expect(none.fixtures.alpha).not.toHaveProperty('last_certified_by');
	});

	it('writes no upstream fields without an upstream, so the pin is judged as before', () => {
		const status = statusFile(three, corpusOf, '2026-12-04', 7).fixtures.alpha;
		expect(status).toMatchObject({ state: 'certified', sha: SHA });
		expect(status).not.toHaveProperty('head');
		expect(status).toMatchObject({ last_certified_by: SHA });
	});

	it('judges a commit on the rows the status file uses, exempt rows left out', () => {
		const exempt = {
			rows: ROWS,
			repos: [{ id: 'alpha', sha: SHA, not_verifiable: { 'file rw': 'no files' } }]
		};
		const dates = ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) =>
			record(d, { rows: { install: { state: 'inline' }, 'queue cron': { state: 'inline' } } })
		);
		const stateOn = (
			history: CertRecord[],
			repo: { sha?: string; not_verifiable?: Record<string, string> }
		) =>
			certificationState(history, {
				fixture: 'alpha',
				rows: rowsFor(exempt.rows, repo),
				now: '2026-12-04',
				intervalDays: 7
			}).state;
		expect(stateOn(dates, exempt.repos[0]!)).toBe('certified');
		expect(stateOn(dates, corpusOf.repos[0]!)).toBe('none');
	});
});

describe('selecting the commit to certify', () => {
	const cfg = {
		rowsPerDay: 100_000,
		reserve: 0.3,
		margin: 1,
		baseRows: 10_000,
		defaultDelivery: 0,
		delivery: {},
		fixtures: ['alpha', 'beta'],
		profileFixtures: []
	};

	it('leaves out a fixture already Certified at its HEAD', () => {
		const day = selectDay(cfg, [], ROWS, heads(cfg.fixtures), false, 7, (f) =>
			f === 'alpha' ? 'current' : 'new'
		);
		expect(picks(day)).toEqual(['beta']);
		expect(day.include.map((e) => e.run)).toEqual([1, 2, 3, 4]);
	});

	it('runs each fixture at the HEAD it resolved', () => {
		const day = selectDay(cfg, [], ROWS, heads(cfg.fixtures, NEW));
		expect(day.include.map((e) => e.sha)).toEqual([NEW, NEW, NEW, NEW]);
	});

	it('leaves out a fixture with no HEAD rather than guess one', () => {
		const day = selectDay(cfg, [], ROWS, { alpha: { head: NEW } });
		expect(picks(day)).toEqual(['alpha']);
	});

	it('takes a fixture back in when its HEAD moves past the commit it was certified at', () => {
		const runs = three;
		const standing = (f: string, head: string) =>
			f === 'alpha'
				? standingOf(
						runs,
						{ fixture: f, rows: ROWS, now: '2026-12-04', intervalDays: 7 },
						head
					)
				: 'new';
		const picked = (head: string) =>
			picks(
				selectDay(
					cfg,
					runs,
					ROWS,
					{ alpha: { head }, beta: { head: SHA } },
					false,
					7,
					standing
				)
			);
		expect(picked(SHA)).toEqual(['beta']);
		expect(picked(NEW).sort()).toEqual(['alpha', 'beta']);
	});
});

describe('the upstream HEAD and release tag', () => {
	const line = (sha: string, ref: string) => `${sha}\t${ref}`;

	it('reads HEAD, the default branch and the highest stable tag', () => {
		const out = [
			'ref: refs/heads/main\tHEAD',
			line(NEW, 'HEAD'),
			line('1'.repeat(40), 'refs/tags/v1.9.0'),
			line('2'.repeat(40), 'refs/tags/v1.10.0'),
			line('3'.repeat(40), 'refs/tags/v2.0.0-rc1'),
			line('4'.repeat(40), 'refs/tags/nightly')
		].join('\n');
		expect(parseUpstream(out)).toEqual({
			head: NEW,
			branch: 'main',
			tag: 'v1.10.0',
			tag_commit: '2'.repeat(40)
		});
	});

	it('uses the commit an annotated tag points at, not the tag object', () => {
		const out = [
			line(NEW, 'HEAD'),
			line('1'.repeat(40), 'refs/tags/2.1'),
			line('5'.repeat(40), 'refs/tags/2.1^{}')
		].join('\n');
		expect(parseUpstream(out)).toEqual({ head: NEW, tag: '2.1', tag_commit: '5'.repeat(40) });
	});

	it('names no branch for a detached HEAD, and no tag for a repository without one', () => {
		expect(parseUpstream(line(NEW, 'HEAD'))).toEqual({ head: NEW });
	});

	it('names no upstream when git printed no HEAD', () => {
		expect(parseUpstream('')).toBeUndefined();
	});

	it('certifies the newest stable tag, and the pinned commit when there is none', async () => {
		const PIN = '7'.repeat(40);
		const remotes: Record<string, string> = {
			tagged: [
				'ref: refs/heads/main\tHEAD',
				line(NEW, 'HEAD'),
				line('2'.repeat(40), 'refs/tags/v1.0.0')
			].join('\n'),
			untagged: ['ref: refs/heads/main\tHEAD', line(NEW, 'HEAD')].join('\n')
		};
		const got = await resolveHeads(
			[
				{ id: 'tagged', repo: 'tagged', sha: PIN },
				{ id: 'untagged', repo: 'untagged', sha: PIN }
			],
			(url) => remotes[url]!,
			async () => undefined
		);
		// a development head past the tag is not what gets certified, so no branch names it
		expect(got['tagged']).toEqual({
			head: '2'.repeat(40),
			tag: 'v1.0.0',
			tag_commit: '2'.repeat(40)
		});
		expect(got['untagged']).toEqual({ head: PIN });
	});

	it('resolves each fixture with its HEAD date, and names one with no HEAD', async () => {
		const asked: string[] = [];
		const got = await resolveHeads(
			[{ id: 'alpha', repo: 'https://example.test/a' }],
			(url) => {
				asked.push(url);
				return line(NEW, 'HEAD');
			},
			async () => '2026-12-07T09:00:00Z'
		);
		expect(got).toEqual({ alpha: { head: NEW, pushed_at: '2026-12-07T09:00:00Z' } });
		expect(asked).toEqual(['https://example.test/a']);
		await expect(
			resolveHeads(
				[{ id: 'beta', repo: 'https://example.test/b' }],
				() => '',
				async () => undefined
			)
		).rejects.toThrow('beta: https://example.test/b has no HEAD to certify');
	});

	it('leaves the date out when GitHub gives none, so the fixture sorts last in its tier', async () => {
		const got = await resolveHeads(
			[{ id: 'alpha', repo: 'https://example.test/a' }],
			() => line(NEW, 'HEAD'),
			async () => undefined
		);
		expect(got.alpha).toEqual({ head: NEW });
	});

	it('names the lane variable for a fixture commit in upper case', () => {
		expect(shaEnv('open_social')).toBe('CORPUS_SHA_OPEN_SOCIAL');
	});

	it('dates the move past the certified commit once, and restarts it on a new certification', () => {
		const moved = upAt(NEW, { pushed_at: '2026-12-04T09:00:00Z' });
		const first = statusFile(three, corpusOf, '2026-12-05', 7, moved);
		expect(first.fixtures.alpha?.moved_at).toBe('2026-12-04');
		// a later commit on the same certification keeps the first date
		const later = upAt(NEW, { pushed_at: '2026-12-20T09:00:00Z' });
		const second = statusFile(three, corpusOf, '2026-12-21', 7, later, first);
		expect(second.fixtures.alpha?.moved_at).toBe('2026-12-04');
		const current = statusFile(three, corpusOf, '2026-12-21', 7, upAt(SHA), second);
		expect(current.fixtures.alpha?.moved_at).toBeUndefined();
	});

	it('reads the committer date of HEAD from the GitHub commit API', async () => {
		const asked: string[] = [];
		const fetcher = (async (url: string) => {
			asked.push(url);
			return new Response(
				JSON.stringify({ commit: { committer: { date: '2026-12-07T09:00:00Z' } } })
			);
		}) as typeof fetch;
		expect(await githubCommitDate('https://github.com/owner/name.git', NEW, fetcher)).toBe(
			'2026-12-07T09:00:00Z'
		);
		expect(asked).toEqual([`https://api.github.com/repos/owner/name/commits/${NEW}`]);
	});
});

describe('standing on the upstream HEAD', () => {
	const at = { fixture: 'alpha', rows: ROWS, now: '2026-12-04', intervalDays: 7 };

	it('is new before any pass, demoted once it earned Certified and a run fails, current at HEAD', () => {
		expect(standingOf([], at, SHA)).toBe('new');
		expect(standingOf(three, at, SHA)).toBe('current');
		expect(standingOf(three, at, NEW)).toBe('moved');
		expect(standingOf([...three, failing('2026-12-04')], at, SHA)).toBe('demoted');
	});
});

describe('the selection order', () => {
	const pool: Record<string, Upstream> = {
		old: { head: 'o'.repeat(40), pushed_at: '2026-12-01T00:00:00Z' },
		fresh: { head: 'f'.repeat(40) },
		moved1: { head: 'm'.repeat(40), pushed_at: '2026-12-05T00:00:00Z' },
		moved2: { head: 'n'.repeat(40), pushed_at: '2026-12-07T00:00:00Z' },
		still: { head: 's'.repeat(40), pushed_at: '2026-12-08T00:00:00Z' }
	};
	const cfgOf = (ids: string[]) => ({
		rowsPerDay: 1_000_000,
		reserve: 0,
		margin: 1,
		baseRows: 1,
		defaultDelivery: 0,
		delivery: {},
		fixtures: ids,
		profileFixtures: []
	});
	const standingOfMap =
		(map: Record<string, Standing>) =>
		(f: string): Standing =>
			map[f] ?? 'new';
	const order = (ids: string[], map: Record<string, Standing>, windowDays = 1) =>
		picks(selectDay(cfgOf(ids), [], ROWS, pool, false, windowDays, standingOfMap(map)));

	it('runs demoted fixtures first, then not yet certified ones, then certified ones with a newer commit', () => {
		expect(
			order(['moved1', 'fresh', 'old'], { old: 'demoted', fresh: 'new', moved1: 'moved' })
		).toEqual(['old', 'fresh', 'moved1']);
	});

	it('runs certified fixtures with a newer commit newest push first, and an unknown date last', () => {
		expect(order(['moved1', 'moved2'], { moved1: 'moved', moved2: 'moved' })).toEqual([
			'moved2',
			'moved1'
		]);
		const undated = { ...pool, moved3: { head: 'p'.repeat(40) } };
		expect(
			picks(
				selectDay(cfgOf(['moved3', 'moved1']), [], ROWS, undated, false, 1, () => 'moved')
			)
		).toEqual(['moved1', 'moved3']);
	});

	it('never picks a fixture certified at its current HEAD', () => {
		expect(order(['still', 'fresh'], { still: 'current' })).toEqual(['fresh']);
	});

	it('still bounds the day by the cap', () => {
		const ids = ['old', 'fresh', 'moved1', 'moved2', 'still'];
		expect(order(ids, {}, 7)).toHaveLength(4);
	});
});

describe('the failure comment', () => {
	const URL1 = 'https://github.com/o/r/actions/runs/1';
	const URL2 = 'https://github.com/o/r/actions/runs/2';
	const farmos = { fixture: 'farmos', plan: 'free', rows: ['install', 'file rw'] };
	const govcms = { fixture: 'govcms', plan: 'paid', rows: ['queue cron'] };
	const created = (failures: (typeof govcms)[]) => {
		const out = mergeFailureComment(undefined, failures, URL1);
		expect(out.action).toBe('create');
		return out.body;
	};

	it('writes nothing when no fixture failed', () => {
		expect(mergeFailureComment(undefined, [], URL1)).toEqual({ action: 'none', body: '' });
	});

	it('creates one marked comment listing every failure and the run', () => {
		const body = created([farmos, govcms]);
		expect(body.split('\n')[0]).toBe(MARKER);
		expect(body).toContain('- farmos (free): install, file rw');
		expect(body).toContain('- govcms (paid): queue cron');
		expect(body).toContain(`Run: ${URL1}`);
	});

	it('leaves a comment that already lists every failure as it is', () => {
		const existing = created([farmos]);
		expect(mergeFailureComment(existing, [farmos], URL2)).toEqual({
			action: 'none',
			body: existing
		});
	});

	it('appends only the missing fixtures, keeping every byte of the existing comment', () => {
		const existing = created([farmos]);
		const out = mergeFailureComment(existing, [farmos, govcms], URL2);
		expect(out.action).toBe('update');
		expect(out.body.startsWith(existing)).toBe(true);
		expect(out.body.split('- farmos (free)')).toHaveLength(2);
		expect(out.body).toContain('- govcms (paid): queue cron');
		expect(out.body.endsWith(`Run: ${URL2}`)).toBe(true);
	});

	it('does not add a line when the same fixture fails again on the same plan', () => {
		const existing = created([farmos]);
		expect(mergeFailureComment(existing, [farmos], URL2).action).toBe('none');
	});

	it('lists a second plan of one fixture on its own line', () => {
		const existing = created([farmos]);
		const paid = { ...farmos, plan: 'paid' };
		const out = mergeFailureComment(existing, [farmos, paid], URL2);
		expect(out.action).toBe('update');
		expect(out.body.match(/^- farmos \(paid\)/gm)).toHaveLength(1);
		expect(out.body.match(/^- farmos \(free\)/gm)).toHaveLength(1);
	});

	it('uses the oldest marked comment and never creates a second one', async () => {
		const comments: Comment[] = [
			{ id: 2, body: created([farmos]), created_at: '2026-12-03T10:00:00Z' },
			{ id: 1, body: created([farmos]), created_at: '2026-12-02T10:00:00Z' },
			{ id: 3, body: 'an unrelated comment', created_at: '2026-12-01T10:00:00Z' }
		];
		expect(pickOldest(comments)?.id).toBe(1);
		const calls: string[] = [];
		const api: CommentApi = {
			list: async () => comments,
			create: async () => {
				calls.push('create');
			},
			update: async (id) => {
				calls.push(`update ${id}`);
			}
		};
		expect(await notifyFailures(api, [farmos, govcms], URL2)).toBe('update');
		expect(calls).toEqual(['update 1']);
	});

	it('excuses a free run that hit a limit the paid plan raises, and a diagnostic run', () => {
		const corpus = { rows: ROWS, repos: [{ id: 'alpha' }] };
		const limited = failing('2026-12-03', 'file rw', {
			plan: 'free',
			limited: 'subrequest-limit'
		});
		const diagnostic = failing('2026-12-03', 'file rw', { plan: 'free', experiment: 'x' });
		const plain = failing('2026-12-03', 'file rw', { plan: 'free' });
		expect(failuresOf([limited, diagnostic, plain], corpus)).toEqual([
			{ fixture: 'alpha', plan: 'free', rows: ['file rw'] }
		]);
	});
});

describe('certification takes only a full deployed block', () => {
	const sha = 'a'.repeat(40);

	it('counts a deployed block as reached only when it is at the pin and was not a partial run', () => {
		expect(reachedDeployed({ sha }, sha)).toBe(true);
		expect(reachedDeployed({ sha, partial: { from: sha } }, sha)).toBe(false);
		expect(reachedDeployed({ sha: 'b'.repeat(40) }, sha)).toBe(false);
		expect(reachedDeployed(undefined, sha)).toBe(false);
	});

	it('cannot certify an earlier result when the run writes none', () => {
		const file = join(mkdtempSync(join(tmpdir(), 'cert-stale-')), 'compatibility.json');
		const original = JSON.stringify({ repos: { alpha: { deployed: { sha } } } });
		const read = () => JSON.parse(readFileSync(file, 'utf8')).repos.alpha.deployed;
		writeFileSync(file, original);
		const restore = setAsideDeployed(file, 'alpha');
		expect(reachedDeployed(read(), sha)).toBe(false);
		restore();
		expect(readFileSync(file, 'utf8')).toBe(original);

		const after = setAsideDeployed(file, 'alpha');
		const fresh = JSON.stringify({ repos: { alpha: { deployed: { sha, date: 'new' } } } });
		writeFileSync(file, fresh);
		after();
		expect(readFileSync(file, 'utf8')).toBe(fresh);
	});

	it('runs the deployed lane with the full-run arguments only, and refuses --rows or --resume', () => {
		expect(certifyLaneArgs('alpha', 'free', [])).toEqual([
			'scripts/e2e/corpus/lane.ts',
			'--deployed',
			'--plan=free',
			'--repo=alpha'
		]);
		expect(certifyLaneArgs('alpha', 'paid', ['--anachron'])).toEqual([
			'scripts/e2e/corpus/lane.ts',
			'--deployed',
			'--plan=paid',
			'--repo=alpha',
			'--anachron'
		]);
		expect(() => certifyLaneArgs('alpha', 'free', ['--rows=update'])).toThrow(
			'certification runs the full lane only'
		);
		expect(() => certifyLaneArgs('alpha', 'free', ['--resume=/x'])).toThrow(
			'certification runs the full lane only'
		);
	});

	it('sets PLAN=paid on a paid run, keeps one the caller gave, and adds nothing on free', () => {
		expect(certifyVars('paid', [])).toEqual(['PLAN=paid']);
		expect(certifyVars('paid', ['KEEL_CODEC=1'])).toEqual(['KEEL_CODEC=1', 'PLAN=paid']);
		expect(certifyVars('paid', ['PLAN=free'])).toEqual(['PLAN=free']);
		expect(certifyVars('free', ['KEEL_CODEC=1'])).toEqual(['KEEL_CODEC=1']);
		expect(certifyVars('free', [])).toEqual([]);
	});
});

describe('the rows a WordPress or Joomla fixture is judged on', () => {
	it('requires 11 WordPress rows, leaving out the container build and the config import', () => {
		const wp = loadCorpus('wordpress');
		const bedrock = wp.repos.find((r) => r.id === 'bedrock')!;
		const own = rowsFor(wp.rows, bedrock);
		expect(own).toHaveLength(11);
		expect(own).not.toContain('container build');
		expect(own).not.toContain('config import');
	});

	it('requires 10 Joomla rows, leaving out the container build, the update and the config import', () => {
		const jm = loadCorpus('joomla');
		const stock = jm.repos.find((r) => r.id === 'stock-joomla-cms-6.2.0')!;
		const own = rowsFor(jm.rows, stock);
		expect(own).toHaveLength(10);
		expect(own).not.toContain('update');
	});
});

describe('the 5xx answers a record keeps', () => {
	const answered = {
		path: '/admin/modules',
		status: 503,
		growthRefused: false,
		reset: false,
		headers: { 'x-cfw-busy': 'slice' },
		body: '{"ok":false,"error":"busy"}'
	};

	it('carries them through appendRecords and a JSON round trip, as the history file stores them', () => {
		const withErrors = record('2026-12-01', { serverErrors: [answered] });
		const [kept] = JSON.parse(JSON.stringify(appendRecords([], [withErrors]))) as CertRecord[];
		expect(kept?.serverErrors).toEqual([answered]);
	});

	it('reads a record written before the field existed without change', () => {
		const old = record('2026-12-01');
		const [kept] = JSON.parse(JSON.stringify(appendRecords([], [old]))) as CertRecord[];
		expect(kept).toEqual(old);
		expect(kept?.serverErrors).toBeUndefined();
	});
});
