#!/usr/bin/env bun
/**
 * Drives one fixture on a throwaway Worker and records the result, or folds those records into the
 * published history.
 *
 *   bun scripts/e2e/certify.ts --fixture=<id> --out=<dir> [--plan=free|paid] [--cpu-ms=<n>] [--anachron]
 *     [--fallback] [--sha=<commit>] [--run=<n>]
 *   bun scripts/e2e/certify.ts --resolve=<json> [--history=<file>]
 *   bun scripts/e2e/certify.ts --select [--history=<file>] [--heads=<json>] [--paid=true|false]
 *   bun scripts/e2e/certify.ts --teardown --fixture=<id> [--run=<n>]
 *   bun scripts/e2e/certify.ts --aggregate --records=<dir> --history=<file> --status=<file>
 *     [--interval-days=<n>] [--heads=<json>]
 *
 * A fixture is certified at its upstream HEAD, resolved with `git ls-remote` (`--sha` names it
 * instead, as the matrix does). `--resolve` writes those heads, with the committer date of each,
 * once per run; `--select` and `--aggregate` read that file so the plan and the publish agree.
 *
 * A run deploys `cfw-e2e-cert-<id>` (`cfw-e2e-cert-r<n>-<id>` for a fixture's later runs that day)
 * through the same path the deployed corpus lane uses, drives the
 * rows with `corpus/lane.ts --deployed`, always tears the worker down, and compares the account with
 * its starting inventory: residue fails the run. The record is written either way, because a failed
 * run is the evidence that demotes a fixture. An account with no budget left writes no record and
 * exits 3. Needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, which the job maps from the
 * `DRUPFLARE_` secrets.
 *
 * A free run starts every fixture. With `--fallback`, one that fails on a limit the paid plan raises
 * (subrequests, CPU, the daily row quota) exits 4 after writing its record, and the job runs the
 * same fixture again with `--plan=paid` on the paid account. A free pass skips paid. A fixture in
 * `paidFixtures` goes straight to paid.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { gitShortSha } from './anachron-deliver';
import {
	appendRecords,
	failingRows,
	freeLimitCause,
	rowsFor,
	standingOf,
	statusFile,
	type CertRecord,
	type CertRow,
	type Standing,
	type StatusFile
} from './certification';
import { measure } from './certify-cost';
import { cmsOfFixture } from './corpus/cms-driver';
import { deployArgs } from './corpus/deploy';
import { anachronDir, type Compatibility, type Corpus } from './corpus/lane';
import { nativeNotes, nativeRoot } from './corpus/project';
import {
	inventory,
	isEmptyInventory,
	leftovers,
	teardownByName,
	type Inventory
} from './live-deploy';
import {
	dayBudget,
	planDay,
	rotationPeriodDays,
	runCost,
	WINDOW_DAYS,
	type Candidate,
	type RotationConfig
} from './rotation';
import { resolveHeads, shaEnv, type Upstream } from './upstream';

const ROOT = join(import.meta.dirname, '..', '..');

/** the exit of a free run, under `--fallback`, that failed on a limit the paid plan raises */
export const FALLBACK_EXIT = 4;

/** the throwaway's name; `teardownByName` refuses anything outside `cfw-e2e-` */
export const certName = (fixture: string, run = 1): string =>
	// the run goes before the fixture, because teardown matches by prefix and a suffix would nest
	`cfw-e2e-cert-${run > 1 ? `r${run}-` : ''}${fixture.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(
		0,
		54
	);

/** the entries of an inventory named for one throwaway, so a sibling job's worker is not residue */
export function ownedBy(inv: Inventory, name: string): Inventory {
	const mine = (list: string[]) =>
		list.filter((e) => e.split(' ').some((p) => p.startsWith(name)));
	return {
		workers: mine(inv.workers),
		durableObjects: mine(inv.durableObjects),
		kv: mine(inv.kv),
		d1: mine(inv.d1)
	};
}

/** the fixture whose native install holds the database a run lands: a sub-project runs on its base distribution's */
export const nativeFixtureOf = (repo: { id: string; base?: string }): string =>
	repo.base ?? repo.id;

/** the sha256 of a file, for telling whether a run changed it */
const digestOf = (path: string): string =>
	createHash('sha256').update(readFileSync(path)).digest('hex');

/** `schedule` for a scheduled workflow run and `dispatch` for everything else */
export const triggerOf = (env: Record<string, string | undefined>): string =>
	env['GITHUB_EVENT_NAME'] === 'schedule' ? 'schedule' : 'dispatch';

/** the lane arguments a certification deployed run passes; a partial run's flags are refused here */
export function certifyLaneArgs(fixture: string, plan: string, flags: readonly string[]): string[] {
	const partial = flags.some((f) => f.startsWith('--rows') || f.startsWith('--resume'));
	if (partial)
		throw new Error('certification runs the full lane only; --rows and --resume are refused');
	return [
		'scripts/e2e/corpus/lane.ts',
		'--deployed',
		`--plan=${plan}`,
		`--repo=${fixture}`,
		...flags
	];
}

/**
 * Whether a deployed block proves the pinned sha was reached in full. A block a partial run wrote carries
 * `partial`, and only a full run can satisfy certification.
 */
export function reachedDeployed(
	block: { sha: string; partial?: unknown } | undefined,
	sha: string
): boolean {
	return block !== undefined && block.sha === sha && block.partial === undefined;
}

/**
 * Removes the fixture's earlier deployed block, so only this run's can be read; the harness keeps the old
 * one when a run writes none. The returned call puts it back if nothing replaced it.
 */
export function setAsideDeployed(file: string, fixture: string): () => void {
	if (!existsSync(file)) return () => undefined;
	const original = readFileSync(file, 'utf8');
	const parsed = JSON.parse(original) as Compatibility;
	const entry = parsed.repos[fixture];
	if (entry?.deployed === undefined) return () => undefined;
	delete entry.deployed;
	writeFileSync(file, `${JSON.stringify(parsed, null, '\t')}\n`);
	return () => {
		const now = JSON.parse(readFileSync(file, 'utf8')) as Compatibility;
		if (now.repos[fixture]?.deployed === undefined) writeFileSync(file, original);
	};
}

/** every row unknown with one reason, for a run that never reached the rows */
export function unreached(rows: readonly string[], why: string): Record<string, CertRow> {
	return Object.fromEntries(rows.map((r) => [r, { state: 'unknown', note: why }]));
}

const flag = (args: readonly string[], name: string) =>
	args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const corpusOf = (): Corpus =>
	parse(readFileSync(join(ROOT, 'config', 'corpus.yml'), 'utf8')) as Corpus;

/** which of a fixture's runs in one day this is, from `--run` */
const runOf = (args: readonly string[]): number => Number(flag(args, 'run')) || 1;

function run(cmd: string, args: string[], env: Record<string, string> = {}) {
	return spawnSync(cmd, args, {
		cwd: ROOT,
		encoding: 'utf8',
		env: { ...process.env, ...env },
		maxBuffer: 256 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'inherit']
	});
}

/** the release the site ran: the package version and the commit the tree was built from */
function releaseId(): string {
	if (process.env['CERTIFY_BUILD']) {
		const v = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string;
		return `${v}+${process.env['CERTIFY_BUILD'].split('+')[0]}`;
	}
	const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string;
	const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
	return `${version}+${sha.status === 0 ? sha.stdout.trim() : 'unknown'}`;
}

/**
 * What the platform holds as a deployed script's CPU ceiling, in milliseconds, or undefined when it
 * holds none (the default). Read before teardown so a run cannot read as a raised ceiling that was
 * never applied.
 */
export async function readCpuLimit(name: string): Promise<number | undefined> {
	const account = process.env['CLOUDFLARE_ACCOUNT_ID'] ?? '';
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${name}/settings`,
		{ headers: { authorization: `Bearer ${process.env['CLOUDFLARE_API_TOKEN'] ?? ''}` } }
	);
	if (!res.ok) throw new Error(`reading the settings of ${name} answered ${res.status}`);
	const body = (await res.json()) as { result?: { limits?: { cpu_ms?: number } } };
	return body.result?.limits?.cpu_ms;
}

/** the reason a run must stop when a raised ceiling was asked for and the deployed one differs */
export function cpuLimitProblem(asked: number, deployed: number | undefined): string | undefined {
	if (asked <= 0 || deployed === asked) return undefined;
	return `a CPU ceiling of ${asked} ms was asked for and the deployed script holds ${deployed ?? 'the default'}`;
}

async function checkCpuLimit(name: string, asked: number): Promise<string | undefined> {
	if (asked <= 0) return undefined;
	try {
		const deployed = await readCpuLimit(name);
		cpuLimitMs = deployed;
		return cpuLimitProblem(asked, deployed);
	} catch (e) {
		return `the deployed CPU ceiling could not be read: ${e instanceof Error ? e.message : String(e)}`;
	}
}

let cpuLimitMs: number | undefined;

/** what the site says it spent, read before teardown because deleting the worker deletes the analytics */
/** the meters of a `/serve-stats` answer: the day's rows and what the growth governor did */
export function meterReading(body: Record<string, unknown>): CertRecord['meters'] {
	if (typeof body['rowsToday'] !== 'number') return undefined;
	const refusals = Number(body['growthRefusals'] ?? 0);
	const log = Array.isArray(body['growthRefusalLog']) ? body['growthRefusalLog'] : undefined;
	const governed = Number(body['governedRuns'] ?? 0);
	return {
		rowsToday: body['rowsToday'],
		...(log && log.length > 0 ? { growthRefusalLog: log as Record<string, unknown>[] } : {}),
		...(body['freshFirst']
			? { freshFirst: body['freshFirst'] as Record<string, unknown> }
			: {}),
		...(body['isolateBytes']
			? { isolateBytes: body['isolateBytes'] as Record<string, unknown> }
			: {}),
		...(refusals > 0 || governed > 0
			? {
					growth: {
						refusals,
						governedRuns: governed,
						lastGoverned: (body['lastGoverned'] ?? null) as Record<
							string,
							unknown
						> | null
					}
				}
			: {})
	};
}

async function readMeters(origin: string): Promise<CertRecord['meters']> {
	try {
		const res = await fetch(new URL('/serve-stats', origin), {
			headers: { authorization: 'Bearer pw-diagnostics' },
			signal: AbortSignal.timeout(30_000)
		});
		const body = (await res.json()) as Record<string, unknown>;
		return meterReading(body);
	} catch {
		return undefined;
	}
}

/**
 * The worker vars a run deploys with. `--paid` only passes the account budget check, so a paid run
 * sets PLAN itself: an unset PLAN is the free plan, whose 100,000 rows a day turn a site read-only
 * at 95 percent.
 */
export function certifyVars(plan: 'free' | 'paid', vars: readonly string[]): string[] {
	return plan === 'paid' && !vars.some((v) => v.startsWith('PLAN='))
		? [...vars, 'PLAN=paid']
		: [...vars];
}

async function certify(args: string[]): Promise<number> {
	const fixture = flag(args, 'fixture');
	const out = flag(args, 'out');
	const plan = flag(args, 'plan') ?? 'free';
	if (!fixture || !out) throw new Error('--fixture=<id> and --out=<dir> are required');
	if (plan !== 'free' && plan !== 'paid') throw new Error('--plan is free or paid');
	const cms = cmsOfFixture(fixture, ROOT) ?? 'drupal';
	if (cms !== 'drupal') throw new Error(`no deployed row driver for ${cms} yet`);
	const corpus = corpusOf();
	const repo = corpus.repos.find((r) => r.id === fixture);
	if (!repo) throw new Error(`no fixture ${fixture} in config/corpus.yml`);
	const listed = rowsFor(corpus.rows, repo);
	// the stock pack has no upstream to resolve; its sha is this tree's commit
	const sha =
		flag(args, 'sha') ??
		(repo.install === 'pack'
			? (gitShortSha(ROOT) ?? 'unversioned')
			: (await resolveHeads([repo]))[fixture]!.head);
	process.env[shaEnv(fixture)] = sha;
	const anachron = args.includes('--anachron');
	// a paid worker can raise the per-request CPU ceiling past the 30 s default, up to 300,000 ms
	const cpuMs = plan === 'paid' ? Number(flag(args, 'cpu-ms') ?? 0) : 0;
	// worker vars for an experiment, set on the deployed script only; the record then says it is one
	const vars = certifyVars(
		plan,
		args.filter((a) => a.startsWith('--var=')).map((a) => a.slice(6))
	);
	const experiment = flag(args, 'experiment');
	const laneFlags = anachron ? ['--anachron'] : [];
	const nth = runOf(args);
	const name = certName(fixture, nth);
	const stem = nth > 1 ? `${fixture}.r${nth}` : fixture;
	const before = await inventory();
	let rows: Record<string, CertRow> = unreached(listed, 'the run did not start');
	let spent = false;
	let reached = false;
	let statsFile = '';
	let skipped: CertRecord['skipped'];
	let limitProblem: string | undefined;
	let meters: CertRecord['meters'];
	let residue = '';
	// landing a native database rewrites the pack's database and its chunks in this tree, so both are put back
	const packDb = join(ROOT, 'assets', 'drupal', 'site.sqlite');
	const packBackupDir = mkdtempSync(join(tmpdir(), 'certify-pack-'));
	const packBackup = join(packBackupDir, 'site.sqlite');
	const packChunks = join(ROOT, 'assets', 'drupal-sql');
	const chunksBackup = join(packBackupDir, 'drupal-sql');
	copyFileSync(packDb, packBackup);
	if (existsSync(packChunks)) cpSync(packChunks, chunksBackup, { recursive: true });
	try {
		const work = process.env['CORPUS_DIR'] ?? join(ROOT, '.corpus');
		const nativeDb = join(nativeRoot(), nativeFixtureOf(repo), 'site.sqlite');
		run('bun', [
			'scripts/e2e/corpus/lane.ts',
			`--repo=${fixture}`,
			'--native-only',
			...laneFlags
		]);
		const deploy = existsSync(nativeDb)
			? run('bun', [
					'scripts/e2e/corpus/deploy.ts',
					`--native=${join(nativeRoot(), nativeFixtureOf(repo))}`,
					`--name=${name}`,
					...(plan === 'paid' ? ['--paid'] : []),
					...(cpuMs > 0 ? [`--cpu-ms=${cpuMs}`] : []),
					...vars.map((v) => `--var=${v}`)
				])
			: run('bun', deployArgs(name, { paid: plan === 'paid', cpuMs, vars }));
		const origin = /\{"origin":"([^"]+)"\}/.exec(deploy.stdout ?? '')?.[1];
		if (!origin) {
			spent = deploy.status === 0;
			rows = unreached(
				listed,
				spent
					? 'the account had no budget left for a run, so none was made'
					: `the deploy failed with exit ${deploy.status}`
			);
		} else if ((limitProblem = await checkCpuLimit(name, cpuMs)) !== undefined) {
			rows = unreached(listed, limitProblem);
			console.error(limitProblem);
		} else {
			statsFile = join(mkdtempSync(join(tmpdir(), 'certify-stats-')), 'stats.json');
			const file = join(
				ROOT,
				'docs',
				anachron ? 'compatibility-anachron.json' : 'compatibility.json'
			);
			const restore = setAsideDeployed(file, fixture);
			const lane = run('bun', certifyLaneArgs(fixture, plan, laneFlags), {
				CORPUS_ORIGIN: origin,
				CORPUS_STATS_OUT: statsFile
			});
			meters = await readMeters(origin);
			const got = existsSync(file)
				? (JSON.parse(readFileSync(file, 'utf8')) as Compatibility).repos[fixture]?.deployed
				: undefined;
			reached = reachedDeployed(got, sha);
			restore();
			if (existsSync(nativeDb))
				skipped = nativeNotes(
					join(nativeRoot(), nativeFixtureOf(repo)),
					join(
						process.env['CORPUS_DIR'] ?? join(ROOT, '.corpus'),
						nativeFixtureOf(repo),
						repo.root ?? '.'
					)
				);
			rows = reached
				? got!.rows
				: unreached(listed, `the deployed lane ended with exit ${lane.status}`);
		}
	} finally {
		if (digestOf(packDb) !== digestOf(packBackup)) {
			copyFileSync(packBackup, packDb);
			rmSync(packChunks, { recursive: true, force: true });
			if (existsSync(chunksBackup)) cpSync(chunksBackup, packChunks, { recursive: true });
		}
		await teardownByName(name, ROOT).catch((e) => {
			residue = `teardown threw: ${e instanceof Error ? e.message : String(e)}`;
		});
		const left = ownedBy(leftovers(before, await inventory()), name);
		if (!isEmptyInventory(left))
			residue = `teardown left resources behind: ${JSON.stringify(left)}`;
	}
	if (spent) return 3;
	const repeatsFile = `${statsFile}.repeats.json`;
	const repeats = (
		statsFile && existsSync(repeatsFile)
			? (JSON.parse(readFileSync(repeatsFile, 'utf8')) as CertRecord['repeats'])
			: []
	)!;
	const errorsFile = `${statsFile}.errors.json`;
	const serverErrors = (
		statsFile && existsSync(errorsFile)
			? (JSON.parse(readFileSync(errorsFile, 'utf8')) as CertRecord['serverErrors'])
			: []
	)!;
	const record: CertRecord = {
		cms,
		fixture,
		sha,
		release: releaseId(),
		plan,
		rows,
		date: new Date().toISOString().slice(0, 10),
		at: new Date().toISOString(),
		trigger: triggerOf(process.env),
		...(experiment ? { experiment } : {}),
		...(process.env['CERTIFY_BUILD'] ? { build: process.env['CERTIFY_BUILD'] } : {}),
		...(skipped ? { skipped } : {}),
		...(statsFile && existsSync(statsFile)
			? { snapshots: JSON.parse(readFileSync(statsFile, 'utf8')) as CertRecord['snapshots'] }
			: {}),
		...(repeats.length > 0 ? { repeats } : {}),
		...(serverErrors.length > 0 ? { serverErrors } : {}),
		...(meters ? { meters } : {}),
		...(cpuLimitMs !== undefined ? { limits: { cpuMs: cpuLimitMs } } : {}),
		run: process.env['GITHUB_RUN_ID'] ? `github:${process.env['GITHUB_RUN_ID']}` : 'local',
		...(anachron
			? {
					anachron:
						gitShortSha(anachronDir([`--anachron`], process.env, ROOT) ?? '') ??
						'unversioned'
				}
			: {})
	};
	const limited = freeLimitCause(record, listed);
	if (limited) record.limited = limited;
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, `${stem}.json`), `${JSON.stringify(record, null, '\t')}\n`);
	const enablesFile = `${statsFile}.enables.json`;
	if (statsFile && existsSync(enablesFile))
		copyFileSync(enablesFile, join(out, `${stem}.enables.json`));
	const bad = failingRows(record, listed);
	console.log(
		`${fixture}: ${bad.length === 0 ? 'every row passed' : `failing ${bad.join(', ')}`}`
	);
	if (residue) {
		console.error(residue);
		return 1;
	}
	if (limited && args.includes('--fallback')) return FALLBACK_EXIT;
	return reached ? 0 : 2;
}

type CertifyConfig = RotationConfig & {
	fixtures: string[];
	profileFixtures: string[];
	/** fixtures that fail the free plan's limits, with the cause recorded in the report */
	paidFixtures?: string[];
	/** fixtures whose core does not accept Drupal 11, run with the anachron arm */
	anachronFixtures?: string[];
};

const certifyConfig = (): CertifyConfig =>
	parse(readFileSync(join(ROOT, 'config', 'corpus-certify.yml'), 'utf8')) as CertifyConfig;

/**
 * The fixtures today's run certifies, with their job timeouts, the commit each one runs at, and the days
 * one rotation takes. A fixture Certified at its HEAD is left out, and so is one with no HEAD. Demoted
 * fixtures run first, then the not yet certified, then those with a newer commit, newest push first.
 */
export function selectDay(
	cfg: CertifyConfig,
	history: readonly CertRecord[],
	rows: readonly string[],
	heads: Record<string, Upstream>,
	allowPaid = false,
	windowDays = WINDOW_DAYS,
	standing: (fixture: string, head: string) => Standing = () => 'new'
): {
	include: {
		fixture: string;
		run: number;
		sha: string;
		timeout: number;
		plan: string;
		fallback: boolean;
		anachron: boolean;
	}[];
	periodDays: number;
} {
	const paid = new Set(cfg.paidFixtures ?? []);
	const newest = history.reduce((d, r) => (r.date > d ? r.date : d), '');
	const since = newest
		? new Date(Date.parse(newest) - COST_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)
		: '';
	const measured = new Map(
		measure(history, { ...cfg, fixtures: cfg.fixtures }, { since, stat: 'median' }).map((m) => [
			m.fixture,
			m
		])
	);
	const candidates: Candidate[] = cfg.fixtures
		.filter((id) => heads[id] !== undefined && (allowPaid || !paid.has(id)))
		.flatMap((id): Candidate[] => {
			const st = standing(id, heads[id]!.head);
			if (st === 'current') return [];
			const runs = history
				.filter((r) => r.fixture === id)
				.sort((a, b) => Date.parse(b.at ?? b.date) - Date.parse(a.at ?? a.date));
			const last = runs[0];
			const firstPass = runs.findIndex((r) => failingRows(r, rows).length === 0);
			const pushedAt = heads[id]!.pushed_at;
			return [
				{
					id,
					cost: paid.has(id)
						? (measured.get(id)?.paid ?? runCost(cfg, id))
						: (measured.get(id)?.free ?? runCost(cfg, id)),
					...(paid.has(id) ? { paid: true } : {}),
					tier: TIER[st],
					...(pushedAt ? { pushedAt } : {}),
					...(last
						? {
								lastRun: last.date,
								lastPassed: failingRows(last, rows).length === 0,
								failedRuns: firstPass === -1 ? runs.length : firstPass
							}
						: {})
				}
			];
		});
	const periodDays = rotationPeriodDays(cfg.fixtures.length, windowDays);
	const day = planDay(candidates, dayBudget(cfg), windowDays);
	if (day.loweredByBudget)
		console.error(
			`::warning::the row budget lowered today's fixtures from ${day.cap} to ${day.ids.length}`
		);
	const runs = new Map<string, number>();
	const include = day.ids.map((fixture) => {
		const fallback = allowPaid && !paid.has(fixture);
		const nth = (runs.get(fixture) ?? 0) + 1;
		runs.set(fixture, nth);
		return {
			fixture,
			run: nth,
			sha: heads[fixture]!.head,
			timeout: (cfg.profileFixtures.includes(fixture) ? 150 : 90) * (fallback ? 2 : 1),
			plan: paid.has(fixture) ? 'paid' : 'free',
			fallback,
			anachron: (cfg.anachronFixtures ?? []).includes(fixture)
		};
	});
	return { include, periodDays };
}

const TIER: Record<Exclude<Standing, 'current'>, 1 | 2 | 3> = { demoted: 1, new: 2, moved: 3 };

/** days of history the median run cost is read from */
const COST_WINDOW_DAYS = 14;

/** the run history a file holds, or none when the file is absent */
function loadHistory(path: string | undefined): CertRecord[] {
	return path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as CertRecord[]) : [];
}

/** the repositories a head resolution covers: the pool, and every fixture with a run */
const wanted = (
	corpus: Corpus,
	cfg: CertifyConfig,
	history: readonly CertRecord[]
): Corpus['repos'] =>
	corpus.repos.filter(
		(r) => cfg.fixtures.includes(r.id) || history.some((h) => h.fixture === r.id)
	);

/** writes the upstream HEAD of every fixture the plan and the aggregate read, so both agree on one HEAD */
async function resolve(args: string[]): Promise<void> {
	const out = flag(args, 'resolve')!;
	const history = loadHistory(flag(args, 'history'));
	const heads = await resolveHeads(wanted(corpusOf(), certifyConfig(), history));
	writeFileSync(out, `${JSON.stringify(heads, null, '\t')}\n`);
}

async function select(args: string[]): Promise<void> {
	const history = loadHistory(flag(args, 'history'));
	const cfg = certifyConfig();
	const corpus = corpusOf();
	const windowDays = Number(flag(args, 'window')) || WINDOW_DAYS;
	const now = new Date().toISOString().slice(0, 10);
	const intervalDays = rotationPeriodDays(cfg.fixtures.length, windowDays);
	const headsPath = flag(args, 'heads');
	const heads: Record<string, Upstream> = headsPath
		? JSON.parse(readFileSync(headsPath, 'utf8'))
		: await resolveHeads(wanted(corpus, cfg, history));
	const standing = (fixture: string, head: string): Standing => {
		const repo = corpus.repos.find((r) => r.id === fixture);
		return repo
			? standingOf(
					history,
					{ fixture, rows: rowsFor(corpus.rows, repo), now, intervalDays },
					head
				)
			: 'new';
	};
	const day = selectDay(
		cfg,
		history,
		corpus.rows,
		heads,
		flag(args, 'paid') !== 'false',
		windowDays,
		standing
	);
	console.log(JSON.stringify(day));
	if (process.env['GITHUB_OUTPUT'])
		writeFileSync(
			process.env['GITHUB_OUTPUT'],
			`matrix=${JSON.stringify({ include: day.include })}\nany=${day.include.length > 0}\nperiod=${day.periodDays}\nwindow=${windowDays}\n`,
			{ flag: 'a' }
		);
}

/** whether a parsed file is a run record, which drops the stray files an older job folded into the history */
export const isRecord = (value: unknown): value is CertRecord => {
	const r = value as Partial<CertRecord> | null;
	return typeof r?.fixture === 'string' && typeof r.rows === 'object' && r.rows !== null;
};

async function aggregate(args: string[]): Promise<void> {
	const records = flag(args, 'records');
	const historyPath = flag(args, 'history');
	const statusPath = flag(args, 'status');
	const cfg = certifyConfig();
	const windowDays = Number(flag(args, 'window')) || WINDOW_DAYS;
	const interval =
		Number(flag(args, 'interval-days')) || rotationPeriodDays(cfg.fixtures.length, windowDays);
	if (!records || !historyPath || !statusPath)
		throw new Error('--records, --history and --status are required');
	const added = (existsSync(records) ? readdirSync(records, { recursive: true }) : [])
		.map(String)
		.filter((f) => f.endsWith('.json') && !f.endsWith('.enables.json'))
		.map((f) => JSON.parse(readFileSync(join(records, f), 'utf8')) as CertRecord)
		.filter(isRecord);
	const history = existsSync(historyPath)
		? (JSON.parse(readFileSync(historyPath, 'utf8')) as unknown[]).filter(isRecord)
		: [];
	const merged = appendRecords(history, added);
	const corpus = corpusOf();
	const headsPath = flag(args, 'heads');
	const upstream: Record<string, Upstream> = headsPath
		? JSON.parse(readFileSync(headsPath, 'utf8'))
		: await resolveHeads(wanted(corpus, cfg, merged));
	const unresolved = corpus.repos
		.filter((r) => merged.some((m) => m.fixture === r.id) && !upstream[r.id])
		.map((r) => r.id);
	if (unresolved.length > 0)
		throw new Error(`no upstream HEAD for ${unresolved.join(', ')}; the status is not written`);
	writeFileSync(historyPath, `${JSON.stringify(merged)}\n`);
	const status = statusFile(
		merged,
		corpus,
		new Date().toISOString().slice(0, 10),
		interval,
		upstream,
		existsSync(statusPath)
			? (JSON.parse(readFileSync(statusPath, 'utf8')) as StatusFile)
			: undefined
	);
	writeFileSync(statusPath, `${JSON.stringify(status, null, '\t')}\n`);
	console.log(
		`${added.length} records added; ${Object.values(status.fixtures).filter((s) => s.state === 'certified').length} certified`
	);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const fixture = flag(args, 'fixture');
	if (args.includes('--aggregate')) await aggregate(args);
	else if (args.includes('--select')) await select(args);
	else if (flag(args, 'resolve')) await resolve(args);
	else if (args.includes('--teardown') && fixture)
		await teardownByName(certName(fixture, runOf(args)), ROOT);
	else process.exit(await certify(args));
}
