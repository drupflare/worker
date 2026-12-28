#!/usr/bin/env bun
/**
 * Loads each corpus repository into a fresh local drupflare site and records what worked.
 *
 *   bun scripts/e2e/corpus/lane.ts [--repo=<id>[,<id>]] [--render-only] [--keep]
 *   bun scripts/e2e/corpus/lane.ts --repo=<id> --anachron=<anachron checkout>
 *   CORPUS_ORIGIN=https://<worker>.workers.dev bun scripts/e2e/corpus/lane.ts --deployed --plan=free --repo=<id>
 *   bun scripts/e2e/corpus/lane.ts --repo=<id> --rows=<row>[,<row>] [--keep]   (a partial run; needs an earlier record)
 *   bun scripts/e2e/corpus/lane.ts --repo=<id> --rows=<row>[,<row>] [--resume=<stateDir>]   (a partial run; resume needs a kept site)
 *   CORPUS_ORIGIN=<origin> bun scripts/e2e/corpus/lane.ts --deployed --plan=<free|paid> --repo=<id> --rows=<row>[,<row>] [--resume=<origin|session.json>]
 *   a resumed deployed run reads CORPUS_OWNER_TOKEN and CORPUS_ADMIN_PASS from the environment, or the session a --keep run wrote
 *   bun scripts/e2e/corpus/lane.ts --rows-for=<HEAD~3..HEAD | path,path>   (the rows a change can affect; no run)
 *   bun scripts/e2e/corpus/lane.ts --cms=<wordpress|joomla> --repo=<id>   (local only; see cms-driver.ts)
 *
 * Every repository is cloned at the commit `config/corpus.yml` pins. A module-shaped one has each
 * of its modules uploaded with `drangler modify upload` and enabled with `/enable`; the site is then
 * driven anonymously and as the administrator, and each capability row is recorded only from an
 * assertion that ran: `inline` when it answered inside the request, `degraded` when it answered with
 * a recorded degradation, `unsupported` with the reason when it was refused, and `unknown` when
 * nothing asserted it. A repository whose install path the lane cannot drive yet is recorded with
 * every row unknown and the reason, never guessed.
 *
 * Results merge into `docs/compatibility.json`, and `docs/architecture/compatibility.md` is rendered from that
 * file alone. With `--anachron` the library at that checkout is delivered first, the Drupal 10 refusal is
 * lifted, `config/corpus-anachron.yml` overrides apply, and results go to `docs/compatibility-anachron.json`
 * alone.
 *
 * With `ACCESS_FILE` set (`CODEX_ACCESS_FILE` is read too), each administrator login writes
 * the owner token, password and session cookie there as JSON, mode 0600. Every login
 * overwrites the file, so it holds the last repository logged into. Nothing is written
 * when neither variable is set.
 *
 * `CORPUS_VARS` adds dev-server vars after the project's own, as `NAME:value` pairs split on commas,
 * with `+` standing for a comma inside a value: `CORPUS_VARS=DURABLEDB_FRAGMENT:1,DURABLEDB_PACK:cfw_page+cfw_plan`.
 * `CORPUS_CONFIG` names the wrangler config the dev server runs (default `wrangler.jsonc`).
 */

import { bakeDriver } from '@drupflare/buildsmith/bake';
import { BudgetMeter, defaultBudget, digestOf } from '@drupflare/buildsmith/core';
import { prepareWordPressProject } from '@drupflare/buildsmith/engine';
import {
	checkoutSource,
	createNodeHost,
	readTree,
	writeTree
} from '@drupflare/buildsmith/hosts/node';
import {
	bakeRuntime,
	resolveDrivers,
	type BakeRuntimeOptions
} from '@drupflare/buildsmith/hosts/node/bake-runtime';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';
import { DEFAULT_MAX_BODY_BYTES } from '../../../src/ops/body-limit';
import {
	LOCK_PACKAGE_CAP,
	LOCK_PATCH_CAP,
	PACKAGE_PATCH_CAP,
	skipReason,
	type LockEntry,
	type LockPatch,
	type ShippedPack
} from '../../../src/ops/composer/lock-install';
import { shippedLock } from '../../../src/ops/composer/lock-map';
import { repositoryValue, type Repository } from '../../../src/ops/composer/repositories';
import {
	base64Bytes,
	extensionFingerprint,
	type PackedContainer
} from '../../../src/ops/packed-container';
import { startDevServer, type DevServer } from '../../dev-server';
import { deliverAnachron, gitShortSha, stageModule, type StagedModule } from '../anachron-deliver';
import { checkNotVerifiable, rowsFor } from '../certification';
import {
	encodeForm,
	ERROR_PAGE,
	FREE_DAILY_ROWS,
	hiddenFields,
	sessionFrom,
	textFields,
	within
} from '../live-deploy';
import { shaEnv } from '../upstream';
import {
	driveRows,
	loadCorpus,
	noteOf,
	parseCms,
	type CmsName,
	type CmsRepo,
	type RowContext
} from './cms-driver';
import { deployedRefusal, driverFor } from './cms-registry';
import { D7_INSTALL, prepareD7, rowAfterEnables } from './d7';
import { packageSources } from './joomla-packages';
import {
	configIdMismatches,
	installPath,
	lockedContrib,
	nativeNotes,
	nativeNoteText,
	nativePlan,
	nativeRoot,
	projectPlan,
	upgradeNote,
	withDeclaredPatches,
	withRegistryProfile,
	type ProjectPlan
} from './project';

// #region the model, exported for the gate

export type RowState = 'inline' | 'parked' | 'degraded' | 'unsupported' | 'unknown';

export type RepoEntry = {
	id: string;
	repo: string;
	sha: string;
	shape: string;
	core: string;
	/** `pack` is the shipped stock pack, deployed as is with no upload: nothing is cloned or installed */
	install: 'modify' | 'project' | 'profile' | 'd7-docker' | 'none' | 'pack';
	/** the directory of the project inside the repository, when it is not the top */
	root?: string;
	modules?: string[];
	checks?: string[];
	/** `runs`, `needs-runtime`, `degrades` or `structural`: what reading the source predicts */
	assessment: string;
	/** the runtime capabilities the codebase reaches for */
	needs: string[];
	/** a private dependency its owner holds a credential for and the rig does not */
	credential?: string;
	/** packages the site around the codebase supplies, which its own composer.json does not declare */
	requires?: Record<string, string>;
	/** recipes under the clone's `recipes/` a native install applies after site:install */
	recipes?: string[];
	/** recipes a clone's own recipe assumes but does not list, added to its copy before install */
	recipe_requires?: Record<string, string[]>;
	/** install-form answers passed to drush site:install, as `form_id.key=value` */
	install_args?: string[];
	/** install flags for a stock pack built from its profile; `[]` takes the defaults */
	site_db?: string[];
	/** packages a credential guards, left out of the native install and named in the note */
	omit?: string[];
	/** the project's composer minimum-stability, which a registry install honours the way composer does */
	stability?: string;
	/** packages installed past the pre-check's conflict, whose conflict the fixture's note names */
	force?: string[];
	/** environment the project reads with `getenv()`, which its own deployment sets on the server */
	env?: Record<string, string>;
	/** the distribution a sub-project runs inside, migrated first with the sub-project on top */
	base?: string;
	database?: string;
	/** what is known about a row independently of drupflare, appended to the lane's own note */
	notes?: Record<string, string>;
	/** rows the fixture cannot verify, with the reason; each leaves this fixture's list */
	not_verifiable?: Record<string, string>;
	/** rows only this fixture is judged on, beyond the corpus list */
	rows?: string[];
};

export type Corpus = { rows: string[]; repos: RepoEntry[] };

export type RepoResult = {
	sha: string;
	lane: string;
	run: string;
	date: string;
	rows: Record<string, { state: RowState; note?: string }>;
	/** the modules and themes the site enabled when the run ended */
	enabled?: string[];
	/** composer packages of type drupal-module, drupal-theme or drupal-profile the lane delivered, any vendor */
	packages?: string[];
	/** machine names of the repository's own modules, themes and profiles the lane uploaded */
	custom?: string[];
	/** the same rows driven against a Worker deployed to a Cloudflare account, kept beside the local run */
	deployed?: DeployedRun;
	/** the fixture's `not_verifiable` from `config/corpus.yml`, so a reader sees why a row is missing */
	not_verifiable?: Record<string, string>;
	/** the CMS of a WordPress or Joomla fixture; a Drupal record leaves it out */
	cms?: string;
	/** the rows the latest partial run refreshed; `from` is the sha every other row was run at */
	partial?: { rows: string[]; at: string; run: string; from: string };
};

/** what a deployed run records; the site page shows Deployed only when every listed row passed at the pinned sha */
export type DeployedRun = {
	sha: string;
	run: string;
	date: string;
	/** the Cloudflare plan of the account the throwaway ran on: `free`, or `paid` */
	plan: string;
	rows: RepoResult['rows'];
	/** the rows the latest partial deployed run refreshed; `from` is the sha every other row was run at */
	partial?: { rows: string[]; at: string; run: string; from: string };
};

export type Compatibility = {
	rows: string[];
	repos: Record<string, RepoResult>;
};

/** every row unknown, which is what a repository nothing has run against reads */
export function unknownRows(rows: string[], note?: string): RepoResult['rows'] {
	return Object.fromEntries(
		rows.map((r) => [
			r,
			note ? { state: 'unknown' as const, note } : { state: 'unknown' as const }
		])
	);
}

/** every row unsupported for one reason, which is what a repository refused before any install reads */
export function unsettled(rows: string[], note: string): RepoResult['rows'] {
	return Object.fromEntries(rows.map((r) => [r, { state: 'unsupported' as const, note }]));
}

/**
 * Rows a run never reached, once the install row says why.
 *
 * An unknown row beside an install that failed is a fact about that repository (nothing was there to
 * drive), so it reads `unsupported` with the install verdict. A lane crash is not settled: it stays
 * unknown because nothing about the repository was learned.
 */
export function settleRows(rows: RepoResult['rows']): RepoResult['rows'] {
	const install = rows['install'];
	if (!install || install.state === 'unknown') return rows;
	const why = (install.note ?? install.state).replace(/\s+/g, ' ').slice(0, 160);
	return Object.fromEntries(
		Object.entries(rows).map(([row, cell]) => [
			row,
			cell.state === 'unknown' && !cell.note && install.state === 'unsupported'
				? { state: 'unsupported' as const, note: `not reached: install ${why}` }
				: cell
		])
	);
}

/** puts a native install's note on the install row, so a record of a patched or advisory-bypassed install says so */
export function withInstallNote(
	rows: RepoResult['rows'],
	note: string | undefined
): RepoResult['rows'] {
	const install = rows['install'];
	if (!note || !install) return rows;
	return {
		...rows,
		install: { ...install, note: [install.note, note].filter(Boolean).join('; ') }
	};
}

/** merges one run into the file, replacing only the repositories it ran */
export function mergeResults(
	file: Compatibility,
	rows: string[],
	ran: Record<string, RepoResult>
): Compatibility {
	// a local run does not erase the deployed record; the site page compares its sha with the pinned one
	const kept = Object.fromEntries(
		Object.entries(ran).map(([id, result]) => {
			const deployed = file.repos[id]?.deployed;
			return [id, deployed && !result.deployed ? { ...result, deployed } : result];
		})
	);
	return { rows, repos: { ...file.repos, ...kept } };
}

/** puts deployed runs beside the local record of the same repository, leaving the local rows as they are */
export function recordDeployed(
	file: Compatibility,
	rows: string[],
	runs: Record<string, DeployedRun>
): Compatibility {
	const repos = { ...file.repos };
	for (const [id, deployed] of Object.entries(runs)) {
		const local = repos[id];
		if (!local) throw new Error(`no local record of ${id} to put a deployed run beside`);
		repos[id] = { ...local, deployed };
	}
	return { rows, repos };
}

/** copies each fixture's exemptions onto its record, so the JSON carries each reason beside the rows */
export function withExemptions(
	file: Compatibility,
	repos: readonly Pick<RepoEntry, 'id' | 'not_verifiable'>[]
): Compatibility {
	const out = { ...file.repos };
	for (const repo of repos) {
		const result = out[repo.id];
		if (result) out[repo.id] = { ...result, not_verifiable: repo.not_verifiable };
	}
	return { ...file, repos: out };
}

// #region partial runs

/**
 * Rows a row's probe reads state from. Derived from the probes in `driveCapabilities` and `driveRepo`: a
 * probe that reaches an admin page needs the login that `auth render` proves, and one that reads the
 * enabled modules needs `install`. `cache rebuild` needs only the booted site, as its probe is written.
 */
export const ROW_NEEDS: Readonly<Record<string, readonly string[]>> = {
	'auth render': ['install'],
	'container build': ['install'],
	'module workflow': ['install'],
	update: ['install', 'auth render'],
	'config import': ['auth render'],
	'entity crud': ['auth render'],
	'form submit': ['auth render'],
	'file rw': ['auth render'],
	'queue cron': ['auth render'],
	'outbound http': ['auth render']
};

/** rows that install the site; a resumed run keeps their recorded cells because the install is not repeated */
const RESUME_HELD = ['install', 'container build'];

/**
 * Source paths and the rows a change to them can affect, first match wins. Patterns are an exact path,
 * a `dir/` prefix or a `*.ext` suffix; a path that matches none maps to every row.
 *
 * Derived: the owner route each probe calls (`src/site/routes.ts`) and the handler that route names
 * (`src/do/routes/*.ts`), and the PHP fragment a probe's page runs (`src/site/php/*`, `src/drupal/php/*`).
 * Judgement: a shared file (`lifecycle.ts`, `serve.ts`, the elastic runner) is listed as every row it can
 * reach rather than the one route it serves; `render/` is every row except `install`, because each page
 * a probe loads goes through it; `driver.json` is the packed PHP, so a sibling change arrives here as all rows.
 */
const PAGE_ROWS = [
	'anon render',
	'auth render',
	'entity crud',
	'form submit',
	'file rw',
	'queue cron',
	'outbound http',
	'update',
	'cache rebuild',
	'config import',
	'module workflow',
	'container build'
];
const OUTBOUND_ROWS = ['outbound http', 'queue cron', 'update'];
const ENABLE_ROWS = ['install', 'container build', 'config import', 'module workflow'];
const ROW_PATHS: readonly (readonly [string, readonly string[] | 'all'])[] = [
	['docs/', []],
	['notes/', []],
	['tests/', []],
	['*.md', []],
	['scripts/e2e/corpus/', 'all'],
	['config/corpus.yml', 'all'],
	['config/corpus-anachron.yml', 'all'],
	['assets/driver.json', 'all'],
	['src/do/routes/lifecycle.ts', 'all'],
	['src/do/routes/serve.ts', 'all'],
	['src/do/serve.ts', 'all'],
	['src/do/elastic.ts', 'all'],
	['src/do/continuation.ts', 'all'],
	['src/do/slice-budget.ts', 'all'],
	['src/elastic/', 'all'],
	['src/do/heavy-routes.ts', ['cache rebuild', 'queue cron', 'update']],
	['src/do/outbound.ts', OUTBOUND_ROWS],
	['src/ops/park-drive.ts', OUTBOUND_ROWS],
	['src/site/php/curl/', ['outbound http']],
	['src/site/php/cron-hook-list.php', ['queue cron']],
	['src/site/php/collect-cron-listeners.php', ['queue cron']],
	['src/ops/updb.ts', ['update']],
	['src/drupal/php/updb.ts', ['update']],
	['src/do/alarm/stepped.ts', ['update']],
	['src/do/stepped-jobs.ts', ['update']],
	['src/do/reconcile.ts', ['update', 'container build']],
	['src/do/fill.ts', ['cache rebuild']],
	['src/do/routes/fill.ts', ['cache rebuild']],
	['src/do/fill-queue.ts', ['cache rebuild']],
	['src/do/rebuild.ts', ['container build']],
	['src/do/routes/rebuild.ts', ['container build']],
	['src/site/php/rebuild/', ['install', 'container build']],
	['src/do/modify.ts', ['install', 'container build', 'module workflow']],
	[
		'src/do/routes/packages.ts',
		['install', 'container build', 'file rw', 'config import', 'module workflow']
	],
	['src/site/php/enable/', ENABLE_ROWS],
	['src/drupal/php/enable.ts', ENABLE_ROWS],
	['src/drupal/php/files.ts', ['file rw']],
	['src/site/php/files-probe.php', ['file rw']],
	['src/do/file-offload.ts', ['file rw']],
	['src/site/php/render/', PAGE_ROWS]
];

/** the rows named, with the prerequisites each one needs, in corpus order; `added` lists what was not asked for */
export function withPrerequisites(
	rows: readonly string[],
	corpusRows: readonly string[]
): { rows: string[]; added: string[] } {
	const want = new Set(rows);
	const added: string[] = [];
	const visit = (row: string) => {
		for (const need of ROW_NEEDS[row] ?? []) {
			if (want.has(need)) continue;
			want.add(need);
			added.push(need);
			visit(need);
		}
	};
	for (const row of rows) visit(row);
	return {
		rows: corpusRows.filter((r) => want.has(r)),
		added: corpusRows.filter((r) => added.includes(r))
	};
}

/**
 * The rows one repository's run drives. A resumed run cannot install, so asking for `install` or
 * `container build` there is refused, and a prerequisite of that kind is dropped rather than recorded.
 */
export function planRows(
	requested: readonly string[],
	fixtureRows: readonly string[],
	resumed: boolean
): { rows: string[]; added: string[]; held: string[] } {
	const inFixture = requested.filter((r) => fixtureRows.includes(r));
	if (resumed) {
		const asked = inFixture.filter((r) => RESUME_HELD.includes(r));
		if (asked.length > 0)
			throw new Error(
				`${asked.join(', ')} install the site, so a resumed run cannot record them; run without --resume`
			);
	}
	const closed = withPrerequisites(inFixture, fixtureRows);
	const held = closed.rows.filter((r) => resumed && RESUME_HELD.includes(r));
	return {
		rows: closed.rows.filter((r) => !held.includes(r)),
		added: closed.added.filter((r) => !held.includes(r)),
		held
	};
}

/** the named rows in corpus order, or undefined when none were named; an unknown name lists the valid ones */
export function parseRows(
	raw: string | undefined,
	corpusRows: readonly string[]
): string[] | undefined {
	if (raw === undefined || raw.trim() === '') return undefined;
	const names = raw
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	const unknown = names.filter((n) => !corpusRows.includes(n));
	if (unknown.length > 0)
		throw new Error(
			`unknown row ${unknown.map((n) => `"${n}"`).join(', ')}; valid rows: ${corpusRows.join(', ')}`
		);
	if (names.length === 0)
		throw new Error(`--rows named no row; valid rows: ${corpusRows.join(', ')}`);
	return corpusRows.filter((r) => names.includes(r));
}

/**
 * One repository's record after a partial run: the selected rows take the fresh cells, every other cell
 * keeps its recorded state, and `from` is the sha those untouched cells were run at.
 */
export function mergePartial(
	previous: RepoResult | undefined,
	fresh: RepoResult,
	selected: readonly string[],
	at: string
): RepoResult {
	if (previous === undefined)
		throw new Error(
			'no earlier record to merge a partial run into; run the full lane once first'
		);
	const from = previous.partial?.from ?? previous.sha;
	if (from !== previous.sha)
		throw new Error(
			'the record mixes two shas from an earlier partial run; run the full lane once at this pin to clear it'
		);
	const rows = { ...previous.rows };
	for (const row of selected) rows[row] = fresh.rows[row] ?? { state: 'unknown' };
	return {
		...previous,
		sha: fresh.sha,
		rows,
		enabled: fresh.enabled ?? previous.enabled,
		packages: fresh.packages ?? previous.packages,
		custom: fresh.custom ?? previous.custom,
		partial: { rows: [...selected], at, run: fresh.run, from }
	};
}

/** `mergePartial` for every repository a partial run drove; the others keep their fresh result */
export function mergePartialRuns(
	file: Compatibility,
	ran: Record<string, RepoResult>,
	selected: Record<string, readonly string[]>,
	at: string
): Record<string, RepoResult> {
	return Object.fromEntries(
		Object.entries(ran).map(([id, result]) => [
			id,
			selected[id] === undefined
				? result
				: mergePartial(file.repos[id], result, selected[id], at)
		])
	);
}

/** why a partial deployed run cannot merge into this record, or undefined when it can */
export function deployedPartialRefusal(
	local: RepoResult | undefined,
	id: string,
	pin: string,
	plan: string | undefined,
	jsonPath: string
): string | undefined {
	if (local === undefined)
		return `no local record of ${id} in ${jsonPath}; run the full lane once first`;
	const d = local.deployed;
	if (d === undefined)
		return `no earlier deployed block for ${id} in ${jsonPath}; run the full deployed lane once first`;
	if (d.sha !== pin)
		return `the deployed block of ${id} is at ${d.sha}, not the pin ${pin}; run the full deployed lane at the pin first`;
	if (d.plan !== plan)
		return `the deployed block of ${id} ran on ${d.plan}, not ${String(plan)}; a partial run stays on one plan`;
	if ((d.partial?.from ?? d.sha) !== d.sha)
		return `the deployed block of ${id} mixes two shas from an earlier partial run; run the full deployed lane once to clear it`;
	return undefined;
}

/**
 * One repository's deployed block after a partial deployed run: selected rows take the fresh cells and
 * every other cell keeps its recorded state. The run must be at the recorded sha and on the recorded plan.
 */
export function mergeDeployed(
	previous: DeployedRun | undefined,
	fresh: DeployedRun,
	selected: readonly string[],
	at: string
): DeployedRun {
	if (previous === undefined)
		throw new Error(
			'no earlier deployed block to merge into; run the full deployed lane once first'
		);
	if (previous.sha !== fresh.sha)
		throw new Error(
			`the deployed block is at ${previous.sha}, not ${fresh.sha}; run the full deployed lane at the pin first`
		);
	if (previous.plan !== fresh.plan)
		throw new Error(
			`the deployed block ran on ${previous.plan}, not ${fresh.plan}; a partial run stays on one plan`
		);
	const from = previous.partial?.from ?? previous.sha;
	if (from !== previous.sha)
		throw new Error(
			'the deployed block mixes two shas from an earlier partial run; run the full deployed lane once to clear it'
		);
	const rows = { ...previous.rows };
	for (const row of selected) rows[row] = fresh.rows[row] ?? { state: 'unknown' };
	return { ...previous, rows, partial: { rows: [...selected], at, run: fresh.run, from } };
}

/** `mergeDeployed` for every repository a partial deployed run drove; the others keep their fresh block */
export function mergeDeployedRuns(
	file: Compatibility,
	runs: Record<string, DeployedRun>,
	selected: Record<string, readonly string[]>,
	at: string
): Record<string, DeployedRun> {
	return Object.fromEntries(
		Object.entries(runs).map(([id, run]) => [
			id,
			selected[id] === undefined
				? run
				: mergeDeployed(file.repos[id]?.deployed, run, selected[id], at)
		])
	);
}

export const LANE_SESSION_FILE = 'lane-session.json';

export type LaneSession = {
	version: 1;
	owner: string;
	pass: string;
	cookie: string;
	/** set by a deployed run; a local session has none */
	origin?: string;
};

/** the owner token, admin password and session cookie a later run needs; mode 0600, never printed */
export function writeLaneSession(dir: string, session: Omit<LaneSession, 'version'>): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, LANE_SESSION_FILE);
	writeFileSync(file, `${JSON.stringify({ version: 1, ...session })}\n`, { mode: 0o600 });
	chmodSync(file, 0o600);
	return file;
}

/** the command that makes a session: a full local run, or a full deployed run, with `--keep` */
export function sessionCommand(repoId: string, origin?: string): string {
	return origin === undefined
		? `create one with a full run: bun scripts/e2e/corpus/lane.ts --repo=${repoId} --keep`
		: `create one with a full deployed run: CORPUS_ORIGIN=<origin> bun scripts/e2e/corpus/lane.ts --deployed --plan=<free|paid> --repo=${repoId} --keep`;
}

/**
 * Reads a session from a directory (its `lane-session.json`) or a file path. A missing, other-version,
 * incomplete or other-origin session names the command that makes one.
 */
export function readLaneSession(path: string, repoId: string, origin?: string): LaneSession {
	const next = sessionCommand(repoId, origin);
	const file =
		existsSync(path) && statSync(path).isDirectory() ? join(path, LANE_SESSION_FILE) : path;
	if (!existsSync(file)) throw new Error(`no lane session in ${path}; ${next}`);
	const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<LaneSession>;
	if (data.version !== 1)
		throw new Error(
			`lane session in ${path} is version ${String(data.version)}, not 1; ${next}`
		);
	if (
		typeof data.owner !== 'string' ||
		typeof data.pass !== 'string' ||
		typeof data.cookie !== 'string'
	)
		throw new Error(`lane session in ${path} is incomplete; ${next}`);
	if (origin !== undefined && data.origin !== origin)
		throw new Error(
			`lane session in ${path} is for ${data.origin ?? 'no origin'}, not ${origin}; ${next}`
		);
	return data as LaneSession;
}

/**
 * The session a deployed `--resume` reads: a session file or directory, or the owner token and admin
 * password from the environment when the value is the origin. The values are never printed.
 */
export function deployedResumeSession(
	value: string,
	origin: string,
	repoId: string,
	env: Record<string, string | undefined>
): LaneSession {
	if (!/^https:\/\//.test(value)) return readLaneSession(value, repoId, origin);
	if (value.replace(/\/$/, '') !== origin)
		throw new Error(
			`--resume names an origin other than CORPUS_ORIGIN; ${sessionCommand(repoId, origin)}`
		);
	const owner = env['CORPUS_OWNER_TOKEN'];
	const pass = env['CORPUS_ADMIN_PASS'];
	if (!owner || !pass)
		throw new Error(
			`--resume=<origin> needs CORPUS_OWNER_TOKEN and CORPUS_ADMIN_PASS set, or a session file; ${sessionCommand(repoId, origin)}`
		);
	return { version: 1, origin, owner, pass, cookie: '' };
}

/** the paths a `--rows-for` value names: a git range is diffed, anything else is a comma list */
export function changedPaths(arg: string, root: string): string[] {
	if (!arg.includes('..'))
		return arg
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s !== '');
	const out = spawnSync('git', ['diff', '--name-only', arg], { cwd: root, encoding: 'utf8' });
	if (out.status !== 0) throw new Error(`git diff ${arg} failed: ${out.stderr.trim()}`);
	return out.stdout.split('\n').filter((s) => s !== '');
}

/** the first ROW_PATHS entry a path matches, expanded to rows; no entry means every row */
export function rowsForPath(path: string, corpusRows: readonly string[]): string[] {
	const hit = ROW_PATHS.find(([pattern]) =>
		pattern.startsWith('*.')
			? path.endsWith(pattern.slice(1))
			: pattern.endsWith('/')
				? path.startsWith(pattern)
				: path === pattern
	);
	const rows = hit?.[1] ?? 'all';
	return rows === 'all' ? [...corpusRows] : rows.filter((r) => corpusRows.includes(r));
}

/** which changed paths reach each row, in corpus order; a row no path reaches is absent */
export function blastRadius(
	paths: readonly string[],
	corpusRows: readonly string[]
): Map<string, string[]> {
	const hits = new Map<string, string[]>();
	for (const path of paths)
		for (const row of rowsForPath(path, corpusRows))
			hits.set(row, [...(hits.get(row) ?? []), path]);
	return new Map(corpusRows.filter((r) => hits.has(r)).map((r) => [r, hits.get(r)!]));
}

/** the arguments the partial-run flags read; the rest of the lane still parses its own */
export function lanePlan(
	args: readonly string[],
	env: Record<string, string | undefined> = {}
): {
	repos?: string[];
	rows?: string;
	resume?: string;
	rowsFor?: string;
	plan?: string;
	cms?: string;
} {
	const value = (name: string) =>
		args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
	const repos = value('--repo');
	return {
		repos: repos === undefined ? undefined : repos.split(','),
		rows: value('--rows') ?? env['CORPUS_ROWS'],
		resume: value('--resume'),
		rowsFor: value('--rows-for'),
		plan: value('--plan'),
		cms: value('--cms')
	};
}

// #endregion

/** the origin a deployed run drives, or undefined for a local one; `--deployed` needs `CORPUS_ORIGIN` */
export function deployedOrigin(
	argv: readonly string[],
	env: Record<string, string | undefined>
): string | undefined {
	if (!argv.includes('--deployed')) return undefined;
	const origin = env['CORPUS_ORIGIN'];
	if (!origin || !/^https:\/\/[^/\s]+\/?$/.test(origin))
		throw new Error('--deployed needs CORPUS_ORIGIN=https://<worker>.<subdomain>.workers.dev');
	return origin.replace(/\/$/, '');
}

/** a deployed worker in the shape of a dev server: nothing to start, stop or read a log from */
export function remoteServer(origin: string): DevServer {
	return { origin, stateDir: '', logFile: '', async stop() {} };
}

const MARK: Record<RowState, string> = {
	inline: 'inline',
	parked: 'parked',
	degraded: 'degraded',
	unsupported: 'unsupported',
	unknown: 'unknown'
};

const PASSING = new Set<RowState>(['inline', 'parked', 'degraded']);

/** the state the website's fixtures page shows for a repository, by the same rule (`sync-fixtures.ts`) */
export function fixtureStatus(
	result: RepoResult | undefined,
	sha: string,
	rows: readonly string[]
): string {
	if (!result || result.sha !== sha) return 'pending';
	if (result.partial !== undefined && result.partial.from !== sha) return 'pending';
	if (Object.keys(result.rows).length === 0) return 'pending';
	const cells = rows.map((row) => result.rows[row]);
	if (cells.every((r) => r?.note?.startsWith('needs upgrade:'))) return 'needs upgrade';
	const passed = cells.filter(passing).length;
	if (passed === rows.length) {
		const d = result.deployed;
		const deployed =
			d !== undefined &&
			d.sha === sha &&
			(d.partial === undefined || d.partial.from === sha) &&
			rows.every((row) => passing(d.rows[row]));
		return deployed ? 'deployed' : 'verified';
	}
	return passed === 0 ? 'unsupported' : `${passed} of ${rows.length}`;
}

/** whether a cell is a row that passed, and an absent cell did not */
const passing = (cell: { state: RowState } | undefined): boolean =>
	cell !== undefined && PASSING.has(cell.state);

type Beat = { ran?: boolean; phase?: string };

/** a clean prepare-and-drain in words: the run id, the phase the last beat reached, whether any unit ran */
export function updateNote(prepared: unknown, drained: unknown): string {
	const id = (prepared as { ran?: { run?: { id?: string } } } | null)?.ran?.run?.id ?? 'unknown';
	const beats = (drained as { ran?: { beats?: Beat[] } } | null)?.ran?.beats ?? [];
	const phase = beats.at(-1)?.phase ?? 'unknown';
	return `prepared run ${id}; drained to phase ${phase}${beats.some((b) => b.ran) ? '' : ', with no unit to run'}`;
}

/** a note as the page prints it; runs recorded before `updateNote()` carried the two JSON bodies, cut at 120 */
export function readableNote(note: string): string {
	const flat = note.replace(/\s+/g, ' ').trim();
	const m = flat.match(/^prepare \{.*?"id":"(\w+)".*?; drain \{(.*)$/);
	if (m) {
		const drain = m[2]!;
		const cut = drain.match(/"phase":"(\w*)/)?.[1] ?? 'unknown';
		const phase = cut !== '' && 'complete'.startsWith(cut) ? 'complete' : cut;
		const ran = /"ran":true,"more"/.test(drain);
		return `prepared run ${m[1]}; drained to phase ${phase}${ran ? '' : ', with no unit to run'}`;
	}
	return flat.length > 400 ? `${flat.slice(0, 397)}...` : flat;
}

/** one line per repository when every noted row shares a reason, otherwise one line per reason */
function noteLines(
	id: string,
	rows: RepoResult['rows'],
	all: string[],
	override?: string
): string[] {
	const groups = new Map<string, string[]>();
	for (const row of all) {
		const note = rows[row]?.note;
		if (!note) continue;
		const text = override ?? readableNote(note);
		groups.set(text, [...(groups.get(text) ?? []), row]);
	}
	if (groups.size === 0) return [];
	const [only] = groups;
	if (groups.size === 1 && only![1].length === all.length) return [`- **${id}**: ${only![0]}`];
	return [`- **${id}**`, ...[...groups].map(([text, rs]) => `  - ${rs.join(', ')}: ${text}`)];
}

/** one line per fixture that exempts rows, naming each row and its reason */
function exemptLines(repo: Pick<RepoEntry, 'id' | 'not_verifiable'>): string[] {
	const exempt = Object.entries(repo.not_verifiable ?? {});
	if (exempt.length === 0) return [];
	return [
		`- **${repo.id}**`,
		...exempt.map(([row, why]) => `  - ${row}: not verifiable; ${why}`)
	];
}

/** the rows and fixtures one table reads; a Drupal corpus and a WordPress or Joomla one both fit */
export type RenderCorpus = {
	rows: string[];
	repos: Pick<RepoEntry, 'id' | 'repo' | 'sha' | 'core' | 'not_verifiable' | 'rows'>[];
};

/** a non-Drupal corpus, rendered in its own table after the Drupal ones */
export type CmsSection = { label: string; corpus: RenderCorpus };

/** a fixture's name, linked to its repository when it has one (the stock pack has none) */
const fixtureLink = (repo: { id: string; repo: string }) =>
	/^https?:\/\//.test(repo.repo) ? `[${repo.id}](${repo.repo})` : repo.id;

/** the matrix as Markdown, rendered from the JSON and nothing else */
export function renderMatrix(
	file: Compatibility,
	corpus: RenderCorpus,
	others: readonly CmsSection[] = []
): string {
	const listOf = (repo: RenderCorpus['repos'][number]) => rowsFor(corpus.rows, repo);
	const statuses = corpus.repos.map((repo) =>
		fixtureStatus(file.repos[repo.id], repo.sha, listOf(repo))
	);
	// a CMS table appears once one of its fixtures has a result, so a Drupal-only file renders as before
	const sections = others
		.filter((s) => s.corpus.repos.some((r) => file.repos[r.id] !== undefined))
		.map((s) => ({
			...s,
			statuses: s.corpus.repos.map((repo) =>
				fixtureStatus(file.repos[repo.id], repo.sha, rowsFor(s.corpus.rows, repo))
			)
		}));
	const sectionTally = sections.map((s) => {
		const count = (test: (x: string) => boolean) => s.statuses.filter(test).length;
		return (
			`${s.label}: ${s.corpus.repos.length} codebases, ` +
			`${count((x) => x === 'verified' || x === 'deployed')} verified, ` +
			`${count((x) => / of /.test(x))} partial, ${count((x) => x === 'unsupported')} unsupported, ` +
			`${count((x) => x === 'pending')} pending.`
		);
	});
	const tally = (s: string) => statuses.filter((x) => x === s).length;
	const partial = statuses.filter((s) => / of /.test(s)).length;
	const lines = [
		'# Compatibility',
		'',
		'Generated by `bun scripts/e2e/corpus/lane.ts` from `docs/compatibility.json`. Two lanes write it: the',
		'local lane drives each codebase on a drupflare site in `wrangler dev`, and the deployed lane drives',
		'it on a Worker deployed to a Cloudflare account. **verified** means every capability passed in the',
		'local lane at the pinned commit, and **deployed** means they also passed on a deployed Worker. A pass',
		'is `inline` (answered inside the request), `parked` (answered through the park) or `degraded`',
		'(answered with a recorded degradation); `unsupported` was refused with a reason, and `unknown` means',
		'no run asserted it. The website fixtures page reads the same file by the same rule.',
		'A row a codebase cannot verify leaves its count and shows as `-`; the reason is under Notes.',
		'',
		`${corpus.repos.length} codebases: ${tally('deployed')} deployed, ${tally('verified')} verified, ` +
			`${partial} partial, ${tally('unsupported')} unsupported, ${tally('needs upgrade')} need an ` +
			`upgrade to Drupal 11, ${tally('pending')} pending.` +
			sectionTally.map((t) => ` ${t}`).join(''),
		'',
		'## Local Runs',
		'',
		`| repository | commit | status | last run | ${file.rows.join(' | ')} |`,
		`| --- | --- | --- | --- | ${file.rows.map(() => '---').join(' | ')} |`
	];
	corpus.repos.forEach((repo, i) => {
		const result = file.repos[repo.id];
		const own = listOf(repo);
		const cells = file.rows.map((row) =>
			own.includes(row) ? MARK[result?.rows[row]?.state ?? 'unknown'] : '-'
		);
		const ranAt = result && result.sha === repo.sha ? result.date : 'never';
		lines.push(
			`| ${fixtureLink(repo)} | \`${repo.sha.slice(0, 8)}\` | ${statuses[i]} | ${ranAt} | ${cells.join(' | ')} |`
		);
	});
	const deployed = corpus.repos.filter((repo) => file.repos[repo.id]?.deployed);
	if (deployed.length > 0) {
		lines.push(
			'',
			'## Deployed Runs',
			'',
			`| repository | commit | date | plan | passed | ${file.rows.join(' | ')} |`,
			`| --- | --- | --- | --- | --- | ${file.rows.map(() => '---').join(' | ')} |`
		);
		for (const repo of deployed) {
			const d = file.repos[repo.id]!.deployed!;
			const own = listOf(repo);
			const passed = own.filter((row) => PASSING.has(d.rows[row]?.state ?? 'unknown')).length;
			const cells = file.rows.map((row) =>
				own.includes(row) ? MARK[d.rows[row]?.state ?? 'unknown'] : '-'
			);
			lines.push(
				`| ${fixtureLink(repo)} | \`${d.sha.slice(0, 8)}\` | ${d.date} | ${d.plan} | ${passed} of ${own.length} | ${cells.join(' | ')} |`
			);
		}
	}
	for (const section of sections) {
		lines.push(
			'',
			`## ${section.label}`,
			'',
			`| repository | commit | status | last run | ${file.rows.join(' | ')} |`,
			`| --- | --- | --- | --- | ${file.rows.map(() => '---').join(' | ')} |`
		);
		section.corpus.repos.forEach((repo, i) => {
			const result = file.repos[repo.id];
			const own = rowsFor(section.corpus.rows, repo);
			const cells = file.rows.map((row) =>
				own.includes(row) ? MARK[result?.rows[row]?.state ?? 'unknown'] : '-'
			);
			const ranAt = result && result.sha === repo.sha ? result.date : 'never';
			lines.push(
				`| ${fixtureLink(repo)} | \`${repo.sha.slice(0, 8)}\` | ${section.statuses[i]} | ${ranAt} | ${cells.join(' | ')} |`
			);
		});
	}
	const notes: string[] = [];
	corpus.repos.forEach((repo, i) => {
		notes.push(...exemptLines(repo));
		const result = file.repos[repo.id];
		if (!result) return;
		const upgrade =
			statuses[i] === 'needs upgrade' ? (upgradeNote(repo.core) ?? undefined) : undefined;
		notes.push(...noteLines(repo.id, result.rows, listOf(repo), upgrade));
	});
	for (const section of sections)
		for (const repo of section.corpus.repos) {
			notes.push(...exemptLines(repo));
			const result = file.repos[repo.id];
			if (result)
				notes.push(...noteLines(repo.id, result.rows, rowsFor(section.corpus.rows, repo)));
		}
	if (notes.length > 0) lines.push('', '## Notes', '', ...notes);
	const failedDeployed = deployed.flatMap((repo) => {
		const d = file.repos[repo.id]!.deployed!;
		const failed = Object.fromEntries(
			Object.entries(d.rows).filter(([, cell]) => !PASSING.has(cell.state))
		);
		return noteLines(repo.id, failed, listOf(repo));
	});
	if (failedDeployed.length > 0)
		lines.push(
			'',
			'## Deployed Notes',
			'',
			'Rows that did not pass on the deployed Worker.',
			'',
			...failedDeployed
		);
	return `${lines.join('\n')}\n`;
}

// #endregion

// #region corpus sensors (CORPUS_SENSORS=1)

/** the sensors only record a run; they change no verdict and are off unless CORPUS_SENSORS is 1 */
export function sensorsOn(): boolean {
	return process.env.CORPUS_SENSORS === '1';
}

/** a line of a dev log the sensors read as a fault in the proxy or the runtime */
export type DropKind =
	| 'proxy-recovered'
	| 'dropped-connection'
	| 'network-lost'
	| 'nosentry'
	| 'workerd-exit'
	| 'uncaught';

export interface DevLogEvent {
	log: string;
	kind: DropKind;
	/** byte offset of the line's first byte in its log file */
	offset: number;
	line: string;
}

const COLOUR = /\x1b\[[0-9;]*m/g;
const FAULTS: [DropKind, RegExp][] = [
	['proxy-recovered', /recovered on attempt \d+ after a dropped connection/],
	['dropped-connection', /dropped connection/],
	['network-lost', /Network connection lost/],
	['nosentry', /NOSENTRY/],
	['workerd-exit', /workerd\b.*\b(exit|exited|restart|restarted|crash|crashed)\b/i],
	['uncaught', /Uncaught Error/]
];
const DEV_LOG = /^dev(-[0-9a-z]+)?\.log$/;

/** the fault lines of one dev log, colour codes removed, each at the byte offset it starts */
export function parseDevLog(text: string, log: string): DevLogEvent[] {
	const events: DevLogEvent[] = [];
	let offset = 0;
	for (const raw of text.split('\n')) {
		const line = raw.replace(COLOUR, '').trim();
		const fault = FAULTS.find(([, re]) => re.test(line));
		if (fault) events.push({ log, kind: fault[0], offset, line: line.slice(0, 300) });
		offset += Buffer.byteLength(raw) + 1;
	}
	return events;
}

/** the log bytes a request covered; logEnd is undefined when a restart moved it to a new log */
export interface SensedWindow {
	log: string;
	logStart: number;
	logEnd?: number;
}

/** each event with the request whose log window holds it, or null when none does */
export function attributeDrops<T extends SensedWindow>(
	events: DevLogEvent[],
	windows: T[]
): (DevLogEvent & { inFlight: T | null })[] {
	return events.map((event) => ({
		...event,
		inFlight:
			windows.find(
				(w) =>
					w.log === event.log &&
					event.offset >= w.logStart &&
					(w.logEnd === undefined || event.offset <= w.logEnd)
			) ?? null
	}));
}

export interface AnswerRecord {
	at: number;
	step: string;
	method: string;
	path: string;
	status: number;
	wallMs: number;
	headers: Record<string, string>;
	body: string;
	log?: string;
	logStart?: number;
	logEnd?: number;
	error?: string;
}

export type AnswerFields = Omit<AnswerRecord, 'headers' | 'body'> & {
	headers: Pick<Headers, 'forEach'>;
	body: string;
};

/** a 4xx, a 5xx or a request that threw (status 0); a 2xx or 3xx is not an error */
export function isRecordable(status: number): boolean {
	return status < 200 || status >= 400;
}

/** one answer as a record: x-cfw-* headers and retry-after, and the body's first `cut` characters */
export function answerRecord(fields: AnswerFields, cut = 400): AnswerRecord {
	return { ...fields, headers: cfwHeaders(fields.headers), body: fields.body.slice(0, cut) };
}

export interface FormField {
	tag: string;
	name?: string;
	id?: string;
	type?: string;
	/** kept for a hidden field only, where a form names its form_id */
	value?: string;
}

export interface FormSummary {
	forms: {
		open: string;
		id?: string;
		fields: FormField[];
		submits: { name?: string; id?: string; value?: string }[];
	}[];
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** one attribute of an HTML tag, or undefined when the tag does not carry it */
function attrOf(tag: string, name: string): string | undefined {
	return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

/** the forms on a page with their open tags, fields and submit buttons; no page text is kept */
export function formSummary(html: string): FormSummary {
	const forms = (html.match(/<form\b[\s\S]*?<\/form>/g) ?? []).map((form) => {
		const open = /<form\b[^>]*>/.exec(form)?.[0] ?? '';
		const fields = [...form.matchAll(/<(input|select|textarea)\b[^>]*>/g)].map((m) => {
			const type = attrOf(m[0], 'type');
			return {
				tag: m[1] ?? '',
				name: attrOf(m[0], 'name'),
				id: attrOf(m[0], 'id'),
				type,
				value: type === 'hidden' ? attrOf(m[0], 'value') : undefined
			};
		});
		const submits = [
			...form.matchAll(/<input\b[^>]*type="submit"[^>]*>/g),
			...form.matchAll(/<button\b[^>]*>/g)
		].map((m) => ({
			name: attrOf(m[0], 'name'),
			id: attrOf(m[0], 'id'),
			value: attrOf(m[0], 'value')
		}));
		return { open, id: attrOf(open, 'id'), fields, submits };
	});
	return { forms };
}

export interface PhpError {
	message: string;
	exception?: string;
	trace?: string;
	channel?: string;
	requestUri?: string;
}

/** the error-level PHP lines of a log slice, kept whole; warnings and other lines are skipped */
export function phpErrors(log: string): PhpError[] {
	const found: PhpError[] = [];
	for (const raw of log.split('\n')) {
		const line = raw.replace(COLOUR, '').trim();
		if (!line.startsWith('{"cfw":"php"')) continue;
		let json: Record<string, unknown>;
		try {
			json = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (json['level'] !== 'error') continue;
		found.push({
			message: str(json['message']) ?? '',
			exception: str(json['exception']),
			trace: str(json['trace']),
			channel: str(json['channel']),
			requestUri: str(json['request_uri'])
		});
	}
	return found;
}

export interface WorkerdRow {
	pid: number;
	lstart: string;
	rssKb: number;
}

/** the rows of `ps -o pid=,lstart=,rss=`; a line that does not have that shape is dropped */
export function workerdRows(ps: string): WorkerdRow[] {
	return ps.split('\n').flatMap((line) => {
		const m = /^\s*(\d+)\s+(.+?)\s+(\d+)\s*$/.exec(line);
		return m ? [{ pid: Number(m[1]), lstart: m[2] ?? '', rssKb: Number(m[3]) }] : [];
	});
}

export interface SensedStats {
	isolateId?: string;
	instance?: string;
	recycles?: number;
	lastRecycle?: unknown;
	alarmFirings?: number;
}

/** the isolate, instance and recycle counters of a /serve-stats answer; absent fields stay undefined */
export function sensedStats(json: Record<string, unknown>): SensedStats {
	const inc = json['incarnation'] as
		{ isolate?: { id?: unknown }; instance?: unknown } | undefined;
	return {
		isolateId: str(inc?.isolate?.id),
		instance: str(inc?.instance),
		recycles: num(json['recycles']),
		lastRecycle: json['lastRecycle'],
		alarmFirings: num(json['alarmFirings'])
	};
}

interface ProcessSnapshot {
	stats?: SensedStats;
	pids: WorkerdRow[];
}

interface SensedRequest extends SensedWindow {
	step: string;
	at: number;
	method: string;
	path: string;
	status: number;
	wallMs: number;
	before: ProcessSnapshot;
	after: ProcessSnapshot;
	/** the first 16 KiB of a 5xx body */
	body?: string;
	error?: string;
	phpErrors?: PhpError[];
}

interface SensorBucket {
	requests: SensedRequest[];
	probe: Record<string, unknown>;
}

const sensorBuckets = new Map<string, SensorBucket>();
let sensorStep = 'prepare';
let sensorDir: string | null = null;
let sensorLogFile: () => string = () => '';

/** starts the sensors for one repository; `logFile` names the dev server's current log */
export function beginSensors(dir: string, logFile: () => string): void {
	mkdirSync(dir, { recursive: true });
	sensorDir = dir;
	sensorLogFile = logFile;
	sensorStep = 'prepare';
	sensorBuckets.clear();
}

function setSensorStep(step: string): void {
	sensorStep = step;
}

function bucket(): SensorBucket {
	const found = sensorBuckets.get(sensorStep);
	if (found) return found;
	const fresh: SensorBucket = { requests: [], probe: {} };
	sensorBuckets.set(sensorStep, fresh);
	return fresh;
}

/** merges what a probe read into the current step's record */
function addProbe(data: Record<string, unknown>): void {
	if (sensorDir === null) return;
	const b = bucket();
	b.probe = { ...b.probe, ...data };
}

function logBytes(file: string): number {
	return file !== '' && existsSync(file) ? statSync(file).size : 0;
}

/** the bytes of one dev log between two offsets; a missing log reads as empty */
function sliceLog(stateDir: string, log: string, from: number, to?: number): string {
	const file = join(stateDir, log);
	if (log === '' || !existsSync(file)) return '';
	return readFileSync(file).subarray(from, to).toString('utf8');
}

async function readStats(origin: string, owner: string): Promise<SensedStats | undefined> {
	try {
		const res = await fetch(new URL('/serve-stats', origin), {
			headers: owner === '' ? {} : { authorization: `Bearer ${owner}` },
			signal: AbortSignal.timeout(30_000)
		});
		const json: unknown = await res.json();
		return json !== null && typeof json === 'object'
			? sensedStats(json as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function workerdPids(): WorkerdRow[] {
	const found = spawnSync('pgrep', ['-f', 'workerd'], { encoding: 'utf8' }).stdout.trim();
	if (found === '') return [];
	const ps = spawnSync('ps', ['-o', 'pid=,lstart=,rss=', '-p', found.split('\n').join(',')], {
		encoding: 'utf8'
	});
	return workerdRows(ps.stdout);
}

async function snapshot(origin: string, owner: string): Promise<ProcessSnapshot> {
	return { stats: await readStats(origin, owner), pids: workerdPids() };
}

/** one request recorded under the current step; isolate and workerd are read either side of it */
async function sensed(
	origin: string,
	owner: string,
	path: string,
	init: RequestInit,
	call: () => Promise<Response>
): Promise<Response> {
	const dir = sensorDir;
	if (dir === null || path.startsWith('/serve-stats')) return call();
	const step = sensorStep;
	const before = await snapshot(origin, owner);
	const file = sensorLogFile();
	const logStart = logBytes(file);
	const started = Date.now();
	const method = init.method ?? 'GET';
	let outcome: { res: Response } | { error: unknown };
	try {
		outcome = { res: await call() };
	} catch (error) {
		outcome = { error };
	}
	const after = await snapshot(origin, owner);
	const status = 'res' in outcome ? outcome.res.status : 0;
	const text =
		'res' in outcome && isRecordable(status)
			? await outcome.res
					.clone()
					.text()
					.catch(() => '')
			: '';
	const req: SensedRequest = {
		step,
		at: started,
		method,
		path: path.slice(0, 300),
		status,
		wallMs: Date.now() - started,
		log: basename(file),
		logStart,
		logEnd: sensorLogFile() === file ? logBytes(file) : undefined,
		before,
		after
	};
	if ('res' in outcome && status >= 500) req.body = text.slice(0, 16 * 1024);
	if ('error' in outcome)
		req.error = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
	bucket().requests.push(req);
	if (isRecordable(status)) {
		const rec = answerRecord({
			at: started,
			step,
			method,
			path: req.path,
			status,
			wallMs: req.wallMs,
			headers: 'res' in outcome ? outcome.res.headers : new Headers(),
			body: text,
			log: req.log,
			logStart,
			logEnd: req.logEnd,
			error: req.error
		});
		appendFileSync(join(dir, 'sensors-responses.ndjson'), `${JSON.stringify(rec)}\n`);
	}
	if ('error' in outcome) throw outcome.error;
	return outcome.res;
}

/** writes one sensors-<step>.json per step so far, so a dead run keeps the steps it finished */
function flushSensors(): void {
	const dir = sensorDir;
	if (dir === null) return;
	for (const [step, b] of sensorBuckets)
		writeFileSync(
			join(dir, `sensors-${step.replace(/\s+/g, '-')}.json`),
			JSON.stringify({ step, ...b }, null, 1)
		);
}

/** after the dev server stops: PHP errors per 5xx, the drops, then the sensors close */
function finishSensors(stateDir: string): void {
	const dir = sensorDir;
	if (dir === null) return;
	const requests = [...sensorBuckets.values()].flatMap((b) => b.requests);
	for (const req of requests)
		if (req.status >= 500)
			req.phpErrors = phpErrors(sliceLog(stateDir, req.log, req.logStart, req.logEnd));
	const logs = existsSync(stateDir) ? readdirSync(stateDir).filter((f) => DEV_LOG.test(f)) : [];
	const events = logs.flatMap((log) =>
		parseDevLog(readFileSync(join(stateDir, log), 'utf8'), log)
	);
	const drops = attributeDrops(events, requests).map((e) => ({
		...e,
		inFlight: e.inFlight && {
			step: e.inFlight.step,
			at: e.inFlight.at,
			method: e.inFlight.method,
			path: e.inFlight.path,
			status: e.inFlight.status
		}
	}));
	flushSensors();
	writeFileSync(join(dir, 'sensors-drops.json'), JSON.stringify(drops, null, 1));
	sensorBuckets.clear();
	sensorDir = null;
}

/** core's default update registry, the one the outbound probe's site fetches from */
const UPDATE_REGISTRY = 'https://updates.drupal.org/release-history';

/** whether a URL answers from the lane process, which is not the worker's own network path */
async function reachable(
	url: string
): Promise<{ reachable: boolean; status?: number; error?: string }> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
		await res.body?.cancel();
		return { reachable: true, status: res.status };
	} catch (e) {
		return { reachable: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** the worker's own outbound diagnostics, read through the owner route */
async function httpStats(site: Local): Promise<Record<string, unknown>> {
	const json = (await site.owned('/serve-stats')).json;
	const keys = ['httpQueue', 'lastHttpDrain', 'lastForward'];
	return Object.fromEntries(keys.filter((k) => k in json).map((k) => [k, json[k]]));
}

// #endregion

// #region driving one site

/** one 5xx answer a run saw, with what says who produced it */
export type ServerError = {
	path: string;
	status: number;
	/** the growth governor's refusal header was on the answer */
	growthRefused: boolean;
	/** the body is the platform's object-reset page */
	reset: boolean;
	/** the value of the rolled-back header, when the answer carried one */
	rolledBack?: string;
	/** the answer carried the object-reset header */
	objectResetHeader?: boolean;
	/** the x-cfw-* headers of the answer, verbatim; no other header is kept */
	headers?: Record<string, string>;
	/** the first {@link SERVER_ERROR_BODY} characters of the body, which carry the message the answer gave */
	body?: string;
};

/** the most 5xx answers a run keeps, so a broken site cannot grow the record without bound */
export const SERVER_ERROR_CAP = 40;

/** the body characters a stored 5xx answer keeps */
export const SERVER_ERROR_BODY = 200;

/** adds a 5xx answer to a run's list, unless the list already holds {@link SERVER_ERROR_CAP} */
export function keepServerError(list: ServerError[], entry: ServerError): void {
	if (list.length < SERVER_ERROR_CAP) list.push(entry);
}

/** the entry a 5xx answer is stored as: its x-cfw-* headers and a body prefix, nothing else from it */
export function serverErrorEntry(
	path: string,
	status: number,
	headers: Headers,
	body: string
): ServerError {
	const cfw: Record<string, string> = {};
	headers.forEach((v, k) => {
		if (k.startsWith('x-cfw-')) cfw[k] = v;
	});
	return {
		path: path.split('?')[0] ?? path,
		status,
		growthRefused: headers.get('x-cfw-growth-refused') === '1',
		reset: body.includes('The site restarted'),
		rolledBack: headers.get('x-cfw-rolled-back') ?? undefined,
		objectResetHeader: headers.has('x-cfw-object-reset'),
		headers: cfw,
		body: body.slice(0, SERVER_ERROR_BODY)
	};
}

/** the x-cfw-* headers and retry-after of an answer, for a record that wants them verbatim */
export function cfwHeaders(headers: Pick<Headers, 'forEach'>): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((v, k) => {
		if (k.startsWith('x-cfw-') || k === 'retry-after') out[k] = v;
	});
	return out;
}

/** an answer of any status that carried the repeat or the effects header */
export type RepeatedAnswer = { path: string; status: number; headers: Record<string, string> };

/** the answers the front worker repeated, 200 included, so a pass keeps the headers a failure would */
export const repeatedAnswers: RepeatedAnswer[] = [];

/** the entry for an answer that carries `x-cfw-retried` or `x-cfw-effects`, or undefined for any other */
export function repeatedAnswer(
	path: string,
	status: number,
	headers: Pick<Headers, 'forEach' | 'has'>
): RepeatedAnswer | undefined {
	if (!headers.has('x-cfw-retried') && !headers.has('x-cfw-effects')) return undefined;
	return { path: path.split('?')[0] ?? path, status, headers: cfwHeaders(headers) };
}

/** what `/serve-stats` says about memory and the growth governor, kept apart from the rest of its answer */
export function pickStats(stats: Record<string, unknown>): Record<string, unknown> {
	const keys = [
		'growthCap',
		'growthRefusals',
		'governedRuns',
		'rolledBackRuns',
		'lastGoverned',
		'growthRefusalLog',
		'freshFirst',
		'isolateBytes',
		'alarmFirings',
		'recycles',
		'incarnation',
		'isolate',
		'demand',
		'demandByPath',
		'fragment',
		'rowsByTable'
	];
	return Object.fromEntries(keys.filter((k) => k in stats).map((k) => [k, stats[k]]));
}

/** the counters that tell a governor refusal, a paged re-run and a platform kill apart */
export function pickSensors(stats: Record<string, unknown>): Record<string, unknown> {
	const keys = [
		'rowsToday',
		'rowsWritten',
		'doRequestsToday',
		'fragment',
		'keel',
		'serveRetry',
		'rebuild',
		'growthCap',
		'growthExempt',
		'growthRefusals',
		'governedRuns',
		'rolledBackRuns',
		'lastGoverned',
		'isolateBytes',
		'recycles',
		'incarnation',
		'renderJob',
		'admission'
	];
	return Object.fromEntries(keys.filter((k) => k in stats).map((k) => [k, stats[k]]));
}

/** the readings taken after a row, for a run that wants to see the memory state around a failure */
export const statsSnapshots: { after: string; stats: Record<string, unknown> }[] = [];

async function snapshotStats(site: Local, after: string): Promise<void> {
	const read = await site.owned('/serve-stats');
	statsSnapshots.push({ after, stats: pickStats(read.json) });
	console.log(`[lane-snap] ${JSON.stringify({ after, ...pickSensors(read.json) })}`);
}

const STATS_CAP = 512 * 1024;

/** the whole /serve-stats body at one verdict step, cut at 512 KiB rather than dropped */
async function captureStats(site: Local, dir: string, step: string): Promise<void> {
	const read = await site.owned('/serve-stats');
	const body = Buffer.from(JSON.stringify(read.json));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `stats-${step}.json`), body.subarray(0, STATS_CAP));
	if (body.length > STATS_CAP)
		console.log(`[lane-stats] ${step} cut at ${STATS_CAP} of ${body.length} bytes`);
	flushSensors();
}

/** the 5xx answers of the repository being driven, so a failing row can say who refused */
export const serverErrors: ServerError[] = [];

/** the class of a 5xx answer; the first that holds counts it, so the classes add up to the answers */
export function serverErrorClass(
	e: ServerError
): 'growth' | 'reset' | 'busy' | 'degrade' | 'rebuild' | 'neither' {
	if (e.growthRefused) return 'growth';
	if (e.reset) return 'reset';
	if (e.headers?.['x-cfw-busy'] !== undefined) return 'busy';
	if (e.headers?.['x-cfw-degrade'] !== undefined) return 'degrade';
	if (e.headers?.['x-cfw-rebuild'] !== undefined) return 'rebuild';
	return 'neither';
}

/** the sentence a failing row carries about the 5xx answers of its run, or undefined when there were none */
export function describeServerErrors(list: readonly ServerError[]): string | undefined {
	if (list.length === 0) return undefined;
	const count = (cls: ReturnType<typeof serverErrorClass>) =>
		list.filter((e) => serverErrorClass(e) === cls).length;
	const header = list.filter((e) => e.objectResetHeader).length;
	const rolled = list.filter((e) => e.rolledBack !== undefined).length;
	const extra =
		header + rolled > 0
			? `; ${header} with the object-reset header, ${rolled} with the rolled-back header`
			: '';
	const capped =
		list.length >= SERVER_ERROR_CAP ? ` (only the first ${SERVER_ERROR_CAP} are stored)` : '';
	return `${list.length} 5xx answers in the run${capped}: ${count('growth')} with the growth-refused header, ${count('reset')} with the object-reset page, ${count('busy')} with x-cfw-busy (slice lease or admission), ${count('degrade')} with x-cfw-degrade (read-only meter), ${count('rebuild')} with x-cfw-rebuild (container rebuild hold), ${count('neither')} neither${extra}`;
}

/**
 * What the flush POST's own answer says about the growth tiers, kept on a pass as well as a
 * failure: whether a refused run was rolled back and whether the front worker repeated the request.
 */
export function flushHeaderNote(headers: Pick<Headers, 'get'>, platformReset = false): string {
	// the platform's reset page is not ours and carries no x-cfw-* header, so a missing header proves nothing
	if (platformReset) return 'the flush POST: a platform reset page carries no x-cfw header';
	const rolled = headers.get('x-cfw-rolled-back') ?? 'none';
	const retried = headers.get('x-cfw-retried') ?? 'none';
	const effects = headers.get('x-cfw-effects');
	const seen = effects === null ? '' : `, x-cfw-effects ${effects}`;
	return `the flush POST: x-cfw-rolled-back ${rolled}, x-cfw-retried ${retried}${seen}`;
}

/** puts the run's 5xx summary on every row that did not pass */
export function withServerErrorNote(
	rows: RepoResult['rows'],
	list: readonly ServerError[]
): RepoResult['rows'] {
	const note = describeServerErrors(list);
	if (!note) return rows;
	return Object.fromEntries(
		Object.entries(rows).map(([name, cell]) => [
			name,
			PASSING.has(cell.state)
				? cell
				: { ...cell, note: [cell.note, note].filter(Boolean).join('; ') }
		])
	);
}

class Local {
	cookie = '';
	/** restarts the dev server; set once the site has one to restart */
	onLost: (() => Promise<void>) | null = null;
	constructor(
		readonly origin: string,
		readonly owner: string
	) {}

	/**
	 * One request, retried once after a restart when the dev server is gone.
	 *
	 * wrangler 4.127 exits on any request its proxy loses (`Network connection lost.` falls through
	 * `handleErrorEvent` to a fatal `error`), and that ended a whole fixture as `Unable to connect`.
	 */
	private send(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
		return sensed(this.origin, this.owner, path, init, () =>
			this.dispatch(path, init, timeoutMs)
		);
	}

	private async dispatch(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
		const once = () =>
			within(`${init.method ?? 'GET'} ${path}`, new URL(path, this.origin), init, timeoutMs);
		try {
			const res = await once();
			const repeat = repeatedAnswer(path, res.status, res.headers);
			if (repeat && repeatedAnswers.length < 200) repeatedAnswers.push(repeat);
			if (res.status >= 500 && serverErrors.length < SERVER_ERROR_CAP) {
				const body = await res
					.clone()
					.text()
					.catch(() => '');
				keepServerError(
					serverErrors,
					serverErrorEntry(path, res.status, res.headers, body)
				);
			}
			// the proxy also reports a lost workerd as a plain 500 with this body, not a thrown error
			if (this.onLost === null || res.status !== 500) return res;
			if (!lostServer(new Error(await res.clone().text()))) return res;
		} catch (e) {
			if (this.onLost === null || !lostServer(e)) throw e;
		}
		await this.onLost();
		return once();
	}

	async page(path: string, auth = false) {
		const get = async () => {
			const res = await this.send(
				path,
				{
					headers: auth && this.cookie ? { cookie: this.cookie } : {},
					redirect: 'manual'
				},
				300_000
			);
			return trace('GET', path, res, await res.text());
		};
		return followRenderJob(get);
	}

	/** a GET that follows same-site redirects to an answer; `via` names each hop, in order */
	async reach(path: string, auth = true, hops = 5) {
		const via: string[] = [];
		let got = await this.page(path, auth);
		for (let i = 0; i < hops; i++) {
			const next = redirectTarget(got.res, this.origin);
			if (next === null || next === path || via.includes(next)) break;
			via.push(next);
			path = next;
			got = await this.page(next, auth);
		}
		return { ...got, via };
	}

	async owned(path: string, init: RequestInit = {}) {
		let res: Response;
		let text: string;
		try {
			res = await this.send(
				path,
				{
					...init,
					headers: { authorization: `Bearer ${this.owner}`, ...init.headers }
				},
				600_000
			);
			text = await res.text();
		} catch (e) {
			return {
				status: 0,
				json: {
					error: `no answer: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200)
				} as Record<string, unknown>
			};
		}
		try {
			return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
		} catch {
			return {
				status: res.status,
				json: { error: text.slice(0, 300) } as Record<string, unknown>
			};
		}
	}

	async upload(
		path: string,
		fields: Record<string, string>,
		file: { field: string; name: string; type: string; bytes: Uint8Array }
	) {
		const form = new FormData();
		for (const [name, value] of Object.entries(fields)) form.append(name, value);
		form.append(file.field, new Blob([file.bytes.slice()], { type: file.type }), file.name);
		const res = await this.send(
			path,
			{
				method: 'POST',
				redirect: 'manual',
				headers: { cookie: this.cookie },
				body: form
			},
			300_000
		);
		return trace('UPLOAD', path, res, await res.text());
	}

	/** runs a Batch API redirect to its end without JavaScript, the way a browser's refresh would */
	async batch(location: string | null): Promise<void> {
		let next = location;
		let waits = 0;
		for (let i = 0; i < 300 && next !== null && next.includes('/batch'); i++) {
			const res = await this.send(
				next,
				{
					headers: { cookie: this.cookie },
					redirect: 'manual'
				},
				300_000
			);
			const body = await res.text();
			// the batch hop became a render job in steps: only this same request can drive it, so it is repeated
			if (isRenderPending(res) && waits++ < 150) {
				const wait = Number(res.headers.get('retry-after'));
				await new Promise((r) => setTimeout(r, (wait > 0 ? wait : 2) * 1000));
				i--;
				continue;
			}
			const refresh = /http-equiv="Refresh"[^>]*URL=([^"]+)"/i.exec(body)?.[1];
			next = res.headers.get('location') ?? (refresh ? unescapeHtml(refresh) : null);
			if (next !== null && !next.includes('/batch')) return;
		}
	}

	async post(path: string, fields: Record<string, string>) {
		const res = await this.send(
			path,
			{
				method: 'POST',
				redirect: 'manual',
				headers: {
					cookie: this.cookie,
					'content-type': 'application/x-www-form-urlencoded'
				},
				body: encodeForm(fields)
			},
			300_000
		);
		return trace('POST', path, res, await res.text());
	}

	async json(path: string, body: unknown, headers: Record<string, string> = {}) {
		const res = await this.send(
			path,
			{
				method: 'POST',
				redirect: 'manual',
				headers: { cookie: this.cookie, 'content-type': 'application/json', ...headers },
				body: JSON.stringify(body)
			},
			300_000
		);
		return trace('POST', path, res, await res.text());
	}
}

/** the same-site path a redirect answer points at, or null when it is not a redirect or leaves the site */
export function redirectTarget(
	res: Pick<Response, 'status' | 'headers'>,
	origin: string
): string | null {
	if (![301, 302, 303, 307, 308].includes(res.status)) return null;
	const location = res.headers.get('location');
	if (location === null) return null;
	const url = new URL(location, origin);
	return url.origin === new URL(origin).origin ? url.pathname + url.search : null;
}

/**
 * The form on a page that asks for agreement: one carrying an unchecked checkbox and a submit button.
 * A distribution's terms page (Open Y sends every administrator there until it is accepted) is one.
 */
export function agreementForm(html: string): string | null {
	for (const form of html.match(/<form[\s\S]*?<\/form>/g) ?? [])
		if (/<input[^>]*type="checkbox"/.test(form) && /<input[^>]*type="submit"/.test(form))
			return form;
	return null;
}

/** the post an administrator makes to accept an agreement form: every box ticked, the first button pressed */
export function agreementFields(form: string): Record<string, string> {
	const fields: Record<string, string> = { ...hiddenFields(form) };
	for (const tag of form.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? []) {
		const name = /name="([^"]*)"/.exec(tag)?.[1];
		if (name) fields[name] = /value="([^"]*)"/.exec(tag)?.[1] ?? '1';
	}
	const button = /<input[^>]*type="submit"[^>]*>/.exec(form)?.[0] ?? '';
	fields['op'] = /value="([^"]*)"/.exec(button)?.[1] ?? 'Save';
	return fields;
}

/**
 * Accepts the interstitial an installed site puts in front of its administration pages, the way its
 * administrator would on first login, and says what stood in the way when it could not.
 */
export async function acceptInterstitial(
	site: Local
): Promise<{ accepted: string | null; via: string[] }> {
	const first = await site.reach('/admin/modules', true);
	if (first.via.length === 0) return { accepted: null, via: [] };
	const at = first.via[first.via.length - 1] as string;
	const form = first.res.status === 200 ? agreementForm(first.body) : null;
	if (form === null) return { accepted: null, via: first.via };
	await site.post(at.split('?')[0] as string, agreementFields(form));
	const again = await site.reach('/admin/modules', true);
	return again.via.length === 0 && again.res.status === 200
		? { accepted: at, via: [] }
		: { accepted: null, via: again.via.length > 0 ? again.via : first.via };
}

/** creates and deletes a user account, for a site with neither content types nor vocabularies */
async function userCrud(site: Local): Promise<{ ok: boolean; note: string }> {
	const add = await site.page('/admin/people/create', true);
	const name = `corpus${Date.now()}`;
	const created = await site.post('/admin/people/create', {
		...hiddenFields(formHtml(add.body, 'user_register_form') ?? add.body),
		...requiredText(add.body),
		name,
		mail: `${name}@example.com`,
		'pass[pass1]': 'corpus-Pass-7731',
		'pass[pass2]': 'corpus-Pass-7731',
		status: '1',
		op: 'Create new account'
	});
	const people = await site.page(`/admin/people?user=${name}`, true);
	const uid = new RegExp(`href="[^"]*/user/(\\d+)"[^>]*>\\s*${name}\\s*<`).exec(people.body)?.[1];
	if (!uid)
		return {
			ok: false,
			note: `no content type or vocabulary; user create answered ${created.res.status}: ${messagesOf(created.body)}`
		};
	const cancel = await site.page(`/user/${uid}/cancel`, true);
	const gone = await site.post(`/user/${uid}/cancel`, {
		...hiddenFields(cancel.body),
		user_cancel_method: 'user_cancel_delete',
		op: 'Confirm'
	});
	await site.batch(gone.res.headers.get('location'));
	const after = await site.page(`/user/${uid}`, true);
	return after.res.status === 404
		? {
				ok: true,
				note: 'no content type or vocabulary; a user account was created and deleted'
			}
		: {
				ok: false,
				note: `no content type or vocabulary; /user/${uid} answered ${after.res.status} after the delete`
			};
}

/** creates and deletes a term in the first vocabulary, for a site that defines no content type */
async function termCrud(site: Local): Promise<{ ok: boolean; note: string }> {
	const vocabularies = await site.page('/admin/structure/taxonomy', true);
	const vid = /\/admin\/structure\/taxonomy\/manage\/([a-z0-9_]+)\/overview/.exec(
		vocabularies.body
	)?.[1];
	if (!vid) return userCrud(site);
	const path = `/admin/structure/taxonomy/manage/${vid}/add`;
	const add = await site.page(path, true);
	const form = formHtml(add.body, `taxonomy_term_${vid}_form`) ?? add.body;
	const created = await site.post(path, {
		...formValues(form),
		...hiddenFields(form),
		...requiredText(add.body),
		...emptyNumbers(add.body),
		'name[0][value]': 'corpus',
		op: 'Save'
	});
	const saved = await site.page(`/admin/structure/taxonomy/manage/${vid}/overview`, true);
	const id = /href="[^"]*\/taxonomy\/term\/(\d+)"[^>]*>\s*corpus\s*</.exec(saved.body)?.[1];
	if (!id)
		return {
			ok: false,
			note: `term create in ${vid} answered ${created.res.status}: ${messagesOf(created.body)} (the site defines no node type, so a term stands in)`
		};
	const del = await site.page(`/taxonomy/term/${id}/delete`, true);
	const gone = await site.post(`/taxonomy/term/${id}/delete`, {
		...hiddenFields(del.body),
		op: 'Delete'
	});
	return [302, 303].includes(gone.res.status)
		? {
				ok: true,
				note: `a term in ${vid} was created and deleted (the site defines no node type)`
			}
		: {
				ok: false,
				note: `term delete answered ${gone.res.status} (the site defines no node type)`
			};
}

/**
 * The owner token a claim answer hands the lane, setting the lane's password when the site was
 * already claimed.
 *
 * A 409 means an earlier claim committed: an earlier try whose answer was lost to a reset, or an
 * earlier run that sent a different password. The lane runs with diagnostics on, so it sets its own
 * password again rather than logging in with one the site never stored.
 */
export async function claimOwner(
	origin: string,
	status: number,
	text: string,
	pass: string,
	fetcher: typeof fetch = fetch
): Promise<string> {
	try {
		const token = (JSON.parse(text) as { ownerToken?: string }).ownerToken ?? '';
		if (token !== '') return token;
	} catch {
		// the caller names the answer
	}
	if (status !== 409 || !/already configured/.test(text)) return '';
	for (let tries = 0; tries < 5; tries++) {
		const reset = await fetcher(new URL('/firstrun?force=1', origin), {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ adminName: 'admin', adminPass: pass }),
			signal: AbortSignal.timeout(CLAIM_MS)
		}).catch((e: unknown) => {
			throw new Error(
				`POST /firstrun?force=1: ${e instanceof Error ? e.message : String(e)} (bound ${CLAIM_MS} ms)`
			);
		});
		const answer = await reset.text();
		if (reset.ok) {
			try {
				return (
					(JSON.parse(answer) as { ownerToken?: string }).ownerToken || 'pw-diagnostics'
				);
			} catch {
				return 'pw-diagnostics';
			}
		}
		// a reset object answers 503 and the next try reaches a fresh one
		if (reset.status !== 503) break;
		await new Promise((r) => setTimeout(r, 2000 * (tries + 1)));
	}
	return '';
}

/** what the access file holds: the owner token, admin password and session cookie */
export function accessFileBody(owner: string, pass: string, cookie: string): string {
	return JSON.stringify({ owner, pass, cookie });
}

/** an attribute by its own name; a bare `type="` also matches `data-paragraphs-split-text-type="` */
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/**
 * What a browser would submit for a form as rendered: every named input with a value, each checked
 * box or radio, each textarea and each select's selected option. A probe that sent only hidden fields
 * dropped a prefilled required value (farmOS's term weight renders as 0) and read the refusal as a gap.
 */
export function formValues(html: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const tag of html.match(/<input[^>]*>/g) ?? []) {
		const name = attr(tag, 'name');
		const type = attr(tag, 'type') ?? 'text';
		if (!name || /^(submit|button|image|file|reset)$/.test(type)) continue;
		if (/^(checkbox|radio)$/.test(type) && !/\bchecked\b/.test(tag)) continue;
		const value = attr(tag, 'value');
		if (value !== undefined) fields[name] = decode(value);
	}
	for (const m of html.matchAll(/<textarea[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
		if (m[2]!.trim() !== '') fields[m[1]!] = decode(m[2]!);
	}
	for (const m of html.matchAll(/<select[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g)) {
		const options = m[2]!.match(/<option[^>]*>/g) ?? [];
		const chosen = options.find((o) => /\bselected\b/.test(o)) ?? options[0];
		const value = chosen === undefined ? undefined : /value="([^"]*)"/.exec(chosen)?.[1];
		if (value !== undefined) fields[m[1]!] = decode(value);
	}
	return fields;
}

const decode = (s: string) =>
	s
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');

/** a value for every empty required text input and textarea, so a type with extra required fields saves */
export function requiredText(html: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const tag of html.match(/<(?:input|textarea)[^>]*>/g) ?? []) {
		const type = tag.startsWith('<textarea') ? 'textarea' : (attr(tag, 'type') ?? 'text');
		if (!/^(text|email|url|number|textarea)$/.test(type)) continue;
		if (!/\brequired\b/.test(tag)) continue;
		const name = attr(tag, 'name');
		if (!name || (attr(tag, 'value') ?? '') !== '') continue;
		fields[name] =
			type === 'email'
				? 'corpus@example.com'
				: type === 'url'
					? 'https://example.com'
					: type === 'number'
						? '0'
						: 'corpus';
	}
	return fields;
}

/** a zero for every empty number input, since a term form can demand a weight the browser would show as 0 */
export function emptyNumbers(html: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const tag of html.match(/<input[^>]*>/g) ?? []) {
		if (attr(tag, 'type') !== 'number') continue;
		const name = attr(tag, 'name');
		if (name && (attr(tag, 'value') ?? '') === '') fields[name] = '0';
	}
	return fields;
}

/** the names of the fields a re-rendered form flagged as invalid, from the `error` class Drupal puts on each */
export function errorFieldNames(html: string): string[] {
	const names: string[] = [];
	for (const tag of html.match(/<(?:input|select|textarea)[^>]*>/g) ?? []) {
		if (!/class="[^"]*\berror\b[^"]*"/.test(tag)) continue;
		const name = /name="([^"]*)"/.exec(tag)?.[1];
		if (name && !names.includes(name)) names.push(name);
	}
	return names;
}

/** the first real option of a select, which is what a person would pick to get past a required one */
function firstOption(html: string, name: string): string | null {
	for (const select of html.match(/<select[\s\S]*?<\/select>/g) ?? []) {
		if (!select.includes(`name="${name}"`)) continue;
		for (const m of select.matchAll(/<option[^>]*value="([^"]*)"/g))
			if (m[1] && m[1] !== '_none') return m[1];
	}
	return null;
}

/** a value for each field a form flagged as invalid: a select's first option, a URL for links, else text */
export function filledFlags(html: string): Record<string, string> {
	// a flagged name that is the array prefix of other fields would make a scalar where PHP wants an array
	const names = [...html.matchAll(/name="([^"]*\[[^"]*)"/g)].map((m) => m[1] as string);
	return Object.fromEntries(
		errorFieldNames(html)
			.filter((n) => !/\[(fids|target_id)\]|_upload/.test(n))
			.filter((n) => !names.some((other) => other.startsWith(`${n}[`)))
			.map((n) => [
				n,
				firstOption(html, n) ?? (/link|url/i.test(n) ? 'https://example.com' : 'corpus')
			])
	);
}

/** the content type a site offers on /node/add, preferring the stock ones a probe was written for */
export function contentTypeFrom(html: string): string | null {
	const types = [...html.matchAll(/href="[^"]*\/node\/add\/([a-z0-9_]+)"/g)].map(
		(m) => m[1] as string
	);
	return (
		types.find((t) => t === 'page') ?? types.find((t) => t === 'article') ?? types[0] ?? null
	);
}

/**
 * The line that stopped a native install, not the first one that sounds bad.
 *
 * A skipped patch prints "Could not apply patch" and the install carries on, so Open Y's note
 * quoted seven skipped patches and missed the TypeError that ended it.
 */
export function nativeCause(lines: readonly string[]): string {
	const kept = lines.filter((l) => !/Could not apply patch|\[warning\]/i.test(l));
	const at = kept.findIndex((l) =>
		/TypeError|PHP Fatal|Uncaught|\[error\]|^(?:\w+\\)*\w*Error: |^In \S+ line \d+:|^Problem \d/.test(
			l
		)
	);
	if (at >= 0) return kept.slice(at, at + 3).join(' | ');
	const cause = kept.filter((l) =>
		/could not|does not exist|fatal:|Exception|\bError\b|not found|blocked/i.test(l)
	);
	return (cause.length > 0 ? cause.slice(0, 4) : kept.slice(-6)).join(' | ');
}

/** a fetch that failed because nothing answered, not because the site did */
export function lostServer(e: unknown): boolean {
	const text =
		e instanceof Error ? `${e.message} ${String((e as { code?: unknown }).code ?? '')}` : '';
	return /Unable to connect|socket connection was closed|Network connection lost|ECONNREFUSED|ECONNRESET|ConnectionRefused/i.test(
		text
	);
}

// a 503 hold is normal while a claim replays, so it gets the long budget; a lost server gets a few
// short retries and then a restart, and the two never spend each other's budget
export const CLAIM_BUDGET = { holds: 150, lostRetries: 3, restarts: 2 } as const;

export interface ClaimTally {
	holds: number;
	lost: number;
	restarts: number;
}

export interface ClaimAnswer {
	status?: number;
	text?: string;
	error?: unknown;
}

export interface ClaimStep {
	action: 'hold' | 'retry' | 'restart' | 'exhausted' | 'answered' | 'rethrow';
	tally: ClaimTally;
	note?: string;
}

/** what the /firstrun claim loop does with one answer, and which budget that spends */
export function claimStep(tally: ClaimTally, answer: ClaimAnswer): ClaimStep {
	const thrown = answer.error !== undefined;
	const message = thrown
		? answer.error instanceof Error
			? answer.error.message
			: String(answer.error)
		: (answer.text ?? '');
	const last = thrown
		? `thrown: ${message}`
		: `status ${answer.status}: ${message.slice(0, 300)}`;
	if (!thrown && answer.status === 503) {
		if (tally.holds >= CLAIM_BUDGET.holds)
			return exhausted(
				tally,
				`503 hold budget (${CLAIM_BUDGET.holds} holds) spent; last ${last}`
			);
		return { action: 'hold', tally: { ...tally, holds: tally.holds + 1, lost: 0 } };
	}
	const lost = thrown
		? lostServer(answer.error) || /UserWorker/.test(message)
		: answer.status === 500;
	if (!lost) return { action: thrown ? 'rethrow' : 'answered', tally };
	if (tally.lost < CLAIM_BUDGET.lostRetries)
		return { action: 'retry', tally: { ...tally, lost: tally.lost + 1 } };
	if (tally.restarts < CLAIM_BUDGET.restarts)
		return {
			action: 'restart',
			tally: { holds: tally.holds, lost: 0, restarts: tally.restarts + 1 }
		};
	return exhausted(
		tally,
		`lost-server budget (${CLAIM_BUDGET.lostRetries} retries, ${CLAIM_BUDGET.restarts} restarts) spent; last ${last}`
	);
}

function exhausted(tally: ClaimTally, note: string): ClaimStep {
	return { action: 'exhausted', tally, note: `/firstrun gave up: ${note}` };
}

/** one line per form post when CORPUS_TRACE is set: status, redirect target and printed messages */
function trace(method: string, path: string, res: Response, body: string) {
	if (process.env.CORPUS_TRACE)
		console.error(
			`[trace] ${method} ${path} -> ${res.status} ${res.headers.get('location') ?? ''} [${res.headers.get('x-cfw-cache') ?? '-'} ${res.headers.get('x-cfw-plan') ?? '-'}] | ${messagesOf(body)}`
		);
	return { res, body };
}

/** one prepare call the claim makes before `/firstrun` itself, as the object answered it */
export type PrepareAnswer = {
	phase: 'warm' | 'consistency';
	status: number;
	body: unknown;
	ms: number;
};

/** a `cache_container` row by its cid and its size in bytes */
export type BakedRow = { cid: string; bytes: number };

/** the `error` a refused answer carries, or the answer's text when it has none */
function answerError(body: unknown): string {
	const error = (body as { error?: unknown } | null)?.error;
	return typeof error === 'string' ? error : String(body).slice(0, 80);
}

/** `skipped` when the object found a baked variant for the module set, `ran` when the phase did the work */
export function prepareOutcome(answer: PrepareAnswer): 'skipped' | 'ran' | 'refused' {
	const body = (answer.body ?? {}) as Record<string, unknown>;
	if (body['skipped'] === 'pack module set') return 'skipped';
	return answer.status === 200 && body['ok'] === true ? 'ran' : 'refused';
}

/**
 * The `baked claim` row. Inline when both prepares skipped and the claim answered 200 in its one call;
 * degraded when a prepare ran, which only happens when the enabled set matches no baked variant.
 */
export function bakedClaimCell(input: {
	phases: PrepareAnswer[];
	claimStatus: number;
	claimMs: number;
	holds: number;
	enabled: string;
	variants: string[];
}): { state: RowState; note: string } {
	const detail = [
		...input.phases.map((p) => {
			const outcome = prepareOutcome(p);
			const reason = outcome === 'refused' ? ` (${p.status} ${answerError(p.body)})` : '';
			return `${p.phase} ${outcome}${reason} in ${p.ms} ms`;
		}),
		`claim answered ${input.claimStatus} in ${input.claimMs} ms after ${input.holds} hold(s)`
	].join('; ');
	const outcomes = input.phases.map(prepareOutcome);
	const shape = input.phases.length === 2 && input.claimStatus === 200 && input.holds === 0;
	if (shape && outcomes.every((o) => o === 'skipped'))
		return {
			state: 'inline',
			note: `both prepare phases skipped on the baked module set ${input.enabled}; ${detail}`
		};
	if (shape && outcomes.every((o) => o !== 'refused'))
		return {
			state: 'degraded',
			note: `the enabled set fingerprint ${input.enabled || 'unread'} matched no baked variant (${input.variants.join(', ') || 'none'}), so a prepare phase ran; ${detail}`
		};
	return { state: 'unsupported', note: `the claim did not finish in one invocation: ${detail}` };
}

/**
 * The `container build` row for a stock deploy. Inline when the variant for the enabled set is the row
 * in place and no rebuild job opened; degraded when a row is in place but it is a rebuilt one.
 */
export function bakedContainerCell(input: {
	enabled: string;
	expected: BakedRow[];
	rows: BakedRow[];
	jobsOpened: number;
	frontStatus: number;
}): { state: RowState; note: string } {
	if (input.frontStatus !== 200)
		return { state: 'unsupported', note: `the front page answered ${input.frontStatus}` };
	if (input.expected.length === 0)
		return {
			state: 'unsupported',
			note: `no baked variant matches the enabled set ${input.enabled || 'unread'}`
		};
	if (input.rows.length === 0)
		return { state: 'unsupported', note: 'cache_container is empty after the claim' };
	const baked = input.expected.every((e) =>
		input.rows.some((r) => r.cid === e.cid && r.bytes === e.bytes)
	);
	const sized = input.expected.map((e) => `${e.bytes} bytes`).join(', ');
	if (baked && input.jobsOpened === 0)
		return {
			state: 'inline',
			note: `the baked row (${sized}) is in place and no rebuild job opened`
		};
	const seen = input.rows.map((r) => `${r.cid} ${r.bytes} bytes`).join(', ');
	return {
		state: 'degraded',
		note: `${baked ? 'the baked row is in place' : `the row in place is not the baked variant (${seen})`}; ${input.jobsOpened} rebuild job sample(s) were open`
	};
}

/** one `[lane-phase]` line: a phase name and its wall in milliseconds, for a run's report */
export function phaseLine(phase: string, ms: number): string {
	return `[lane-phase] ${JSON.stringify({ phase, ms })}`;
}

/** the directory holding `<module>.info.yml`, searched breadth-first under the clone */
export function moduleDir(root: string, module: string): string | null {
	const queue = [root];
	while (queue.length > 0) {
		const dir = queue.shift() as string;
		if (existsSync(join(dir, `${module}.info.yml`))) return dir;
		for (const name of readdirSync(dir)) {
			if (
				name.startsWith('.') ||
				name === 'node_modules' ||
				name === 'vendor' ||
				name === 'tests'
			)
				continue;
			const full = join(dir, name);
			if (statSync(full).isDirectory()) queue.push(full);
		}
	}
	return null;
}

/**
 * The drupal.org projects the modules' own info files depend on and the repository does not carry.
 *
 * `project:module (>=6.0.3, <7.0)` is how an info file names a contrib dependency; the composer
 * constraint is the parenthesised range with its spaces removed. Core (`drupal:`) is never fetched.
 */
export function infoRequires(root: string, modules: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const module of modules) {
		const at = moduleDir(root, module);
		if (at === null) continue;
		const info = parse(readFileSync(join(at, `${module}.info.yml`), 'utf8')) as {
			dependencies?: string[];
		};
		for (const dep of info.dependencies ?? []) {
			const m = /^([a-z0-9_]+):([a-z0-9_]+)\s*(?:\(([^)]*)\))?/.exec(dep.trim());
			if (!m || m[1] === 'drupal' || moduleDir(root, m[2]!) !== null) continue;
			out[`drupal/${m[1]}`] = (m[3] ?? '').replace(/\s+/g, '');
		}
	}
	return out;
}

/** the names a repository's composer.json says it replaces */
export function composerReplaces(root: string): Set<string> {
	const file = join(root, 'composer.json');
	if (!existsSync(file)) return new Set();
	const doc = JSON.parse(readFileSync(file, 'utf8')) as { replace?: Record<string, string> };
	return new Set(Object.keys(doc.replace ?? {}));
}

/** what the repository's own composer.json requires beyond the platform and core */
export function composerRequires(root: string): Record<string, string> {
	const file = join(root, 'composer.json');
	if (!existsSync(file)) return {};
	const requires =
		(JSON.parse(readFileSync(file, 'utf8')) as { require?: Record<string, string> }).require ??
		{};
	return Object.fromEntries(
		Object.entries(requires).filter(
			([name]) =>
				name.includes('/') &&
				!name.startsWith('drupal/core') &&
				!name.startsWith('composer/')
		)
	);
}

function clone(repo: Pick<RepoEntry, 'repo' | 'sha'>, into: string): void {
	if (existsSync(join(into, '.git'))) {
		const head = spawnSync('git', ['-C', into, 'rev-parse', 'HEAD'], {
			encoding: 'utf8'
		}).stdout.trim();
		if (head === repo.sha) return;
	}
	mkdirSync(into, { recursive: true });
	const run = (args: string[]) => {
		const r = spawnSync('git', args, { cwd: into, encoding: 'utf8' });
		if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.slice(0, 300)}`);
	};
	run(['init', '-q']);
	spawnSync('git', ['remote', 'remove', 'origin'], { cwd: into });
	run(['remote', 'add', 'origin', repo.repo]);
	run(['fetch', '-q', '--depth', '1', 'origin', repo.sha]);
	run(['checkout', '-q', 'FETCH_HEAD']);
}

// #region module-shaped repositories

/**
 * The row verdict for a repository the lane must not run, or null when it should run.
 *
 * With anachron loaded a core below Drupal 11 is what the library is for, so only the composer
 * plugin refusal stays.
 */
export function refusalFor(repo: RepoEntry, opts: { anachron?: boolean } = {}): string | null {
	if (repo.shape === 'composer-plugin')
		return `not a site: ${repo.id} is a composer plugin that patches other packages at install time`;
	return opts.anachron === true ? null : upgradeNote(repo.core);
}

/** the keys `config/corpus-anachron.yml` may override on a corpus entry */
const ANACHRON_KEYS = ['install', 'modules', 'checks', 'root', 'core', 'force', 'notes'] as const;

export type AnachronOverride = Partial<Pick<RepoEntry, (typeof ANACHRON_KEYS)[number]>>;

/** the corpus entry with its anachron override laid over it; `notes` merge per row, the rest replace */
export function withAnachronOverride(
	repo: RepoEntry,
	overrides: Record<string, AnachronOverride>
): RepoEntry {
	const over = overrides[repo.id];
	if (over === undefined) return repo;
	const unknown = Object.keys(over).filter(
		(k) => !(ANACHRON_KEYS as readonly string[]).includes(k)
	);
	if (unknown.length > 0)
		throw new Error(
			`corpus-anachron.yml: ${repo.id} sets ${unknown.join(', ')}, which is not overridable`
		);
	return { ...repo, ...over, ...(over.notes ? { notes: { ...repo.notes, ...over.notes } } : {}) };
}

/**
 * The anachron checkout `--anachron` names, or undefined without the flag.
 *
 * A bare `--anachron` and an empty `--anachron=` take `ANACHRON_DIR`, then `../anachron` beside the
 * worker.
 */
export function anachronDir(
	args: readonly string[],
	env: Record<string, string | undefined>,
	workerRoot: string
): string | undefined {
	const flag = args.find((a) => a === '--anachron' || a.startsWith('--anachron='));
	if (flag === undefined) return undefined;
	const given = flag.slice('--anachron='.length);
	return resolve(given || env['ANACHRON_DIR'] || join(workerRoot, '..', 'anachron'));
}

/** where a run writes: the verified record, or the anachron one with no matrix page */
export function resultPaths(
	root: string,
	anachron: boolean
): { json: string; matrix: string | undefined } {
	return anachron
		? { json: join(root, 'docs', 'compatibility-anachron.json'), matrix: undefined }
		: {
				json: join(root, 'docs', 'compatibility.json'),
				matrix: join(root, 'docs', 'architecture', 'compatibility.md')
			};
}

/** the run stamp, which names the anachron checkout when one was loaded */
export function stampRun(run: string, anachronSha: string | undefined): string {
	return anachronSha === undefined ? run : `${run}+anachron:${anachronSha}`;
}

/** drangler's per-request timeout for an upload; its 15 s default cancelled a 164-blob commit that needs about 30 s on a deployed site */
export const UPLOAD_REQUEST_TIMEOUT_MS = '300000';

/** the `/install` path for one package; `force` skips the shipped-lock pre-check */
export function installUrl(
	name: string,
	want: string | null | undefined,
	stability: string | undefined,
	force: boolean,
	repositories: readonly Repository[] = []
): string {
	const listed = repositories
		.map((r) => `&repository=${encodeURIComponent(repositoryValue(r))}`)
		.join('');
	return `/install?module=${encodeURIComponent(name)}${want ? `&version=${encodeURIComponent(want)}` : ''}&deps=1${stability ? `&stability=${stability}` : ''}${force ? '&force=1' : ''}${listed}`;
}

/** the static GET paths a module's routing file declares, which a workflow check can visit */
export function routePaths(routingYml: string, limit = 6): string[] {
	const routes = (parse(routingYml) ?? {}) as Record<
		string,
		{ path?: string; methods?: string[]; defaults?: Record<string, unknown> }
	>;
	const out: string[] = [];
	for (const route of Object.values(routes)) {
		const path = route.path;
		if (typeof path !== 'string' || path.includes('{') || path.includes('.')) continue;
		if (route.methods && !route.methods.includes('GET')) continue;
		const d = route.defaults ?? {};
		if (!('_form' in d) && !('_controller' in d) && !('_entity_list' in d)) continue;
		if (!out.includes(path)) out.push(path);
		if (out.length >= limit) break;
	}
	return out;
}

/** the dependency the installer named in a refusal, or null */
export function missingDependency(message: string): string | null {
	return /missing its dependency module ([a-z0-9_]+)/.exec(message)?.[1] ?? null;
}

/** a project's environment as the worker's `DRUPAL_ENV_<NAME>` vars, which PHP reads with `getenv()` */
export function projectEnv(env: Record<string, string> | undefined): Record<string, string> {
	return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [`DRUPAL_ENV_${k}`, v]));
}

/**
 * `CORPUS_VARS` as dev-server vars: `NAME:value` entries split on commas. A `+` in a value stands
 * for a comma, so a list such as `DURABLEDB_PACK` fits the separator (`cfw_page+cfw_plan`).
 */
export function parseCorpusVars(raw: string | undefined): Record<string, string> {
	const vars: Record<string, string> = {};
	for (const entry of (raw ?? '').split(',')) {
		const item = entry.trim();
		if (item === '') continue;
		const colon = item.indexOf(':');
		if (colon <= 0) throw new Error(`CORPUS_VARS entry "${item}" is not NAME:value`);
		vars[item.slice(0, colon).trim()] = item.slice(colon + 1).replaceAll('+', ',');
	}
	return vars;
}

/** the module whose namespace a missing-class refusal names, or null for core and other shapes */
export function missingClassModule(message: string): string | null {
	const named = /Class "Drupal\\([A-Za-z0-9_]+)\\[^"]*" not found/.exec(message)?.[1];
	return named === undefined || /^(core|component)$/i.test(named) ? null : named.toLowerCase();
}

/** the last error-looking line of wrangler's log, which is the only account of a 500 the page hides */
export function lastError(logFile: string): string | undefined {
	if (!logFile || !existsSync(logFile)) return undefined;
	const lines = readFileSync(logFile, 'utf8')
		.split('\n')
		.filter((l) => /(Fatal error|Uncaught|Exception|Error:|ERROR)/.test(l));
	const last = lines.at(-1);
	return last ? `log: ${last.replace(/\s+/g, ' ').slice(0, 300)}` : undefined;
}

type Registry = { vendors: string[]; tried: Set<string> };
type Enable = (module: string) => Promise<{ status: number; json: Record<string, unknown> }>;

/** installs the first registry package named after a module no file provides, or reports none */
async function provideFromRegistry(site: Local, module: string, reg: Registry): Promise<boolean> {
	if (reg.tried.has(module)) return false;
	reg.tried.add(module);
	for (const pkg of [`drupal/${module}`, ...reg.vendors.map((v) => `${v}/${module}`)]) {
		const got = await site.owned(`/install?module=${encodeURIComponent(pkg)}&deps=1`, {
			method: 'POST'
		});
		const own = ((got.json['installed'] ?? []) as Record<string, unknown>[]).find(
			(one) => one['name'] === pkg
		);
		if (own?.['ok'] === true) return true;
	}
	return false;
}

/** enables a module, enabling each dependency the installer names first and fetching any no file provides */
async function enableWithDeps(
	enable: Enable,
	site: Local,
	module: string,
	reg: Registry,
	depth = 0
): Promise<{ ok: true } | { ok: false; error: string }> {
	const got = await enable(module);
	if (got.json['ok'] === true || got.json['alreadyEnabled'] === true) return { ok: true };
	const message = String(got.json['throwMessage'] ?? '');
	const dep = missingDependency(message);
	if (dep !== null && depth < 25) {
		const first = await enableWithDeps(enable, site, dep, reg, depth + 1);
		if (!first.ok) return first;
		return enableWithDeps(enable, site, module, reg, depth + 1);
	}
	if (/due to missing modules/.test(message) && (await provideFromRegistry(site, module, reg)))
		return enableWithDeps(enable, site, module, reg, depth + 1);
	const raw = String(got.json['raw'] ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	const booted = got.json['booted'] === undefined ? '' : JSON.stringify(got.json['booted']);
	const why =
		message ||
		`${String(got.json['error'] ?? JSON.stringify(got.json))}${booted ? ` (boot: ${booted.slice(0, 320)})` : ''}${raw ? ` (output: ${raw.slice(0, 240)})` : ''}`;
	return {
		ok: false,
		error: `enabling ${module} was refused: ${why.slice(0, 400)}${got.json['throwAt'] ? ` at ${String(got.json['throwAt'])}` : ''}${got.json['step'] === undefined ? '' : ` (step ${String(got.json['step'])}, ${String(got.json['next'])} of ${String(got.json['total'])} done)`}`
	};
}

const CAPPED = /larger than one install may take/;

/**
 * `/install?deps=1`, resumed past the per-call package cap.
 *
 * Each capped entry names a package the site did not reach; installing it with deps continues the
 * graph, and the site skips everything already installed. Open Y's tree is larger than one call.
 */
async function installWithDeps(
	site: Local,
	pkg: string,
	constraint: string | null | undefined,
	stability?: string,
	replaced: Set<string> = new Set(),
	forced: Set<string> | 'all' = new Set(),
	repositories: readonly Repository[] = []
): Promise<Record<string, unknown>> {
	const call = (name: string, want: string | null | undefined) =>
		site.owned(
			installUrl(name, want, stability, forced === 'all' || forced.has(name), repositories),
			{ method: 'POST' }
		);
	let first = await call(pkg, constraint);
	// a registry fetch the local runtime lost is transient; the site keeps what it already installed
	for (let i = 0; i < 2 && /Network connection lost/.test(String(first.json['error'] ?? '')); i++)
		first = await call(pkg, constraint);
	if (!Array.isArray(first.json['installed'])) return first.json;
	let results = first.json['installed'] as Record<string, unknown>[];
	for (let round = 0; round < 10; round++) {
		const capped = results.filter((r) => r['ok'] !== true && CAPPED.test(String(r['error'])));
		if (capped.length === 0) break;
		results = results.filter((r) => !capped.includes(r));
		for (const r of capped) {
			const got = await call(String(r['name']), r['constraint'] as string | null);
			results.push(
				...((got.json['installed'] as Record<string, unknown>[] | undefined) ?? [
					{ ok: false, name: r['name'], error: installFailure(got.json) }
				])
			);
		}
	}
	// a name the repository's own package replaces is satisfied once the repository is uploaded
	results = results.filter((r) => r['ok'] === true || !replaced.has(String(r['name'])));
	return { ok: results.every((r) => r['ok'] === true), name: pkg, installed: results };
}

// #region chunked enables

/** one `/enable` answer: the status and the parsed body */
export type Answer = { status: number; json: Record<string, unknown> };

/** `start` and `max` are modules per call; the other two are the soft meters a chunk is held at */
export type ChunkBounds = {
	start: number;
	max: number;
	rssSoftMiB: number;
	slicesSoft: number;
	/** enables the listed modules from the end, for a second order to compare a digest against */
	reverse?: boolean;
};

/** the signals of one chunk; `deltas` holds the change in each pressure counter across it */
export type ChunkSignals = {
	ok: boolean;
	memoryError: boolean;
	deltas: Record<string, number>;
	slices: number;
	rssMiB: number | null;
};

/** what one chunk did, one per chunk of the run; written to `<stats>.chunks.json` */
export type ChunkRecord = {
	index: number;
	size: number;
	modules: string[];
	startedAt: string;
	wallMs: number;
	posts: number;
	slices: number;
	pages: number;
	faults: number;
	bytes: number;
	rows: number;
	phases: Record<string, number>;
	before: ChunkPoint;
	after: ChunkPoint;
	deltas: Record<string, number>;
	rssMiBPeak: number | null;
	rssMeter: string;
	ok: boolean;
	reason: string | null;
	nextSize: number;
	decision: string;
	splitInto: [string[], string[]] | null;
	extensions: string[] | null;
	/** modules of an ok chunk the reply did not name as added, which a dropped list would also leave */
	notNamed: string[];
	/** calls repeated on the same chunk because the site restarted before it ran a slice */
	coldRetries?: number;
	/** modules of a failed chunk the site already had enabled when the failure was read */
	committed?: string[];
};

type ChunkPoint = { counters: Record<string, number>; cutPeakBytes: number; frames: number };

type ChunkAcc = {
	posts: number;
	slices: number;
	pages: number;
	faults: number;
	bytes: number;
	rows: number;
	phases: Record<string, number>;
	rss: number | null;
	cutPeakBytes: number;
	frames: number;
};

/** the `/serve-stats` counters that rise when the site is under memory pressure */
const PRESSURE = [
	'keel.memoryOverCap',
	'growthRefusals',
	'rolledBackRuns',
	'recycles',
	'keel.noProgressFailures',
	'keel.rowCapFailures'
];

const RSS_METER = 'local only: resident size of workerd from ps -C workerd';

/** the chunk trace of this run, written beside the stats file */
export const chunkTrace: ChunkRecord[] = [];

/** milliseconds per phase; `enable` includes `revive` and `awaitRebuild`, which overlap it */
export const phaseMarks = {
	stage: 0,
	upload: 0,
	revive: 0,
	awaitRebuild: 0,
	enable: 0
};

/** the file a trace kind is written to beside the stats file */
export function sidecarPath(statsOut: string, kind: 'chunks' | 'phases'): string {
	return `${statsOut}.${kind}.json`;
}

/** the chunk limits from the environment; `CORPUS_CHUNK_MAX=1` is one module per call */
export function chunkBounds(env: NodeJS.ProcessEnv = process.env): ChunkBounds {
	const count = (value: string | undefined, fallback: number) => {
		const n = Number(value);
		return Number.isInteger(n) && n >= 1 ? n : fallback;
	};
	const max = count(env['CORPUS_CHUNK_MAX'], 48);
	return {
		start: Math.min(count(env['CORPUS_CHUNK_START'], 48), max),
		max,
		rssSoftMiB: count(env['CORPUS_CHUNK_RSS_SOFT_MIB'], 2048),
		slicesSoft: count(env['CORPUS_CHUNK_SLICES_SOFT'], 12),
		...(env['CORPUS_CHUNK_ORDER'] === 'reverse' ? { reverse: true } : {})
	};
}

/** the worker's memory failures, each cited by the line that writes it */
const MEMORY_CLASSES: RegExp[] = [
	// src/do/growth/cap.ts:232, the GrowthRefused message
	/ran out of memory under the growth cap/,
	// src/do/growth/cap.ts:259, the page body of a refused GET
	/needed more memory than the site is allowed/,
	// src/do/growth/cap.ts:266, the body of a refused write
	/ran out of memory and was stopped/,
	// src/do/routes/packages.ts:647 and src/do/rebuild.ts:427, a refused step
	/needs more memory than the site is allowed/,
	// src/ops/json-reply.ts:72, a run that ended in exit(); see also body.exited in isMemoryFailure
	/ended with exit\(\) before the harness answered/,
	// src/do/routes/packages.ts:538, the interpreter dropped to free its heap (a forced recycle)
	/dropped the interpreter to free its heap/,
	// the page a Durable Object that the platform reset (memory or wall time) answers with
	/The site restarted while answering this request/
];

/** the text an enable answer carries when it failed, across the fields the worker fills */
export function replyText(body: Record<string, unknown>): string {
	return ['throwMessage', 'error', 'raw', 'why', 'withMissing']
		.map((k) => body[k])
		.map((v) => (Array.isArray(v) && v.length > 0 ? `not enabled: ${v.join(', ')}` : v))
		.filter((v): v is string => typeof v === 'string' && v !== '')
		.join(' | ');
}

/** whether a failed enable was the worker running out of memory; a status 0 is a dropped worker */
export function isMemoryFailure(status: number, body: Record<string, unknown>): boolean {
	if (status === 0 || body['exited'] === true) return true;
	const text = replyText(body);
	return MEMORY_CLASSES.some((re) => re.test(text));
}

/** repeats of one chunk after the site restarted before running a slice, before it is halved */
export const COLD_RETRIES = 3;
const COLD_WAIT_MS = 20_000;

/** a restart page on a call that ran no slice: a cold site, which says nothing about the chunk's size */
export function restartedCold(got: Answer, slices: number): boolean {
	return (
		slices === 0 &&
		got.json['ok'] !== true &&
		/The site restarted while answering this request/.test(replyText(got.json))
	);
}

/** halves on memory pressure, doubles when clean, holds at a soft limit or a plain failure */
export function nextChunkSize(
	size: number,
	signals: ChunkSignals,
	bounds: ChunkBounds
): { size: number; reason: string } {
	const pressed = Object.entries(signals.deltas)
		.filter(([, d]) => d > 0)
		.map(([k]) => k);
	if (signals.memoryError || pressed.length > 0)
		return {
			size: Math.max(1, Math.floor(size / 2)),
			reason: signals.memoryError ? 'memory error' : `pressure: ${pressed.join(', ')}`
		};
	if (!signals.ok) return { size, reason: 'not a memory error; size held' };
	const slow = signals.slices > bounds.slicesSoft;
	const hot = signals.rssMiB !== null && signals.rssMiB >= bounds.rssSoftMiB;
	if (slow || hot)
		return {
			size,
			reason: [
				slow ? `slices ${signals.slices} above ${bounds.slicesSoft}` : '',
				hot
					? `rss ${Math.round(signals.rssMiB ?? 0)} MiB at or above ${bounds.rssSoftMiB}`
					: ''
			]
				.filter(Boolean)
				.join('; ')
		};
	return { size: Math.min(bounds.max, size * 2), reason: 'clean' };
}

/** stable dependency order; deps outside the list are dropped; a cycle keeps input order */
export function topoOrder(modules: string[], depsOf: (module: string) => string[]): string[] {
	const listed = new Set(modules);
	const deps = new Map(
		modules.map((m) => [m, depsOf(m).filter((d) => listed.has(d) && d !== m)] as const)
	);
	const left = [...modules];
	const emitted = new Set<string>();
	const out: string[] = [];
	while (left.length > 0) {
		let at = left.findIndex((m) => (deps.get(m) ?? []).every((d) => emitted.has(d)));
		if (at < 0) at = 0;
		const [m] = left.splice(at, 1) as [string];
		out.push(m);
		emitted.add(m);
	}
	return out;
}

/** the modules an info file names as dependencies; core (`drupal:`) is left out */
export function infoDepends(root: string, module: string): string[] {
	const at = moduleDir(root, module);
	if (at === null) return [];
	const info = parse(readFileSync(join(at, `${module}.info.yml`), 'utf8')) as {
		dependencies?: string[];
	};
	return (info.dependencies ?? []).flatMap((dep) => {
		const m = /^(?:([a-z0-9_]+):)?([a-z0-9_]+)/.exec(dep.trim());
		return m && m[1] !== 'drupal' ? [m[2] as string] : [];
	});
}

/** the resident size of the local workerd processes in MiB; null where `ps -C` does not exist */
export function workerdRssMiB(): number | null {
	const got = spawnSync('ps', ['-C', 'workerd', '-o', 'rss='], { encoding: 'utf8' });
	if (got.error !== undefined || got.status !== 0) return null;
	const kib = got.stdout.split('\n').reduce((sum, line) => sum + (Number(line.trim()) || 0), 0);
	return kib / 1024;
}

/** the value at a dotted path of a serve-stats answer, or 0 */
function statValue(obj: Record<string, unknown>, path: string): number {
	const v = path
		.split('.')
		.reduce<unknown>(
			(o, k) =>
				o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined,
			obj
		);
	return typeof v === 'number' ? v : 0;
}

function chunkPoint(stats: Record<string, unknown>): ChunkPoint {
	const counters: Record<string, number> = {};
	for (const k of PRESSURE) counters[k] = statValue(stats, k);
	return {
		counters,
		cutPeakBytes: statValue(stats, 'keel.cutPeakBytes'),
		frames: statValue(stats, 'keel.frames')
	};
}

/** adds one poll's reply to a chunk's totals; slices and pages (a level at the cut) keep the largest */
function absorb(acc: ChunkAcc, json: Record<string, unknown>): void {
	acc.slices = Math.max(acc.slices, statValue(json, 'slice'));
	acc.pages = Math.max(acc.pages, statValue(json, 'pages'));
	acc.faults += statValue(json, 'faults');
	acc.bytes += statValue(json, 'bytes');
	acc.rows += statValue(json, 'rows');
	const phases = json['phases'];
	if (phases !== null && typeof phases === 'object')
		for (const [k, v] of Object.entries(phases))
			if (typeof v === 'number') acc.phases[k] = (acc.phases[k] ?? 0) + v;
}

/** the chunk's modules the reply names as added, plus the first when it was already enabled */
function enabledIn(chunk: string[], json: Record<string, unknown>): string[] {
	const named = new Set(Array.isArray(json['added']) ? (json['added'] as string[]) : []);
	if (json['alreadyEnabled'] === true && chunk[0] !== undefined) named.add(chunk[0]);
	return chunk.filter((m) => named.has(m));
}

/** enables several modules per call; a failed chunk splits, six failures in a row go single */
export async function enableInChunks(input: {
	modules: string[];
	depsOf: (module: string) => string[];
	enable: (
		module: string,
		withModules?: string[],
		polled?: (got: Answer) => Promise<void>
	) => Promise<Answer>;
	single: (module: string) => Promise<{ ok: true } | { ok: false; error: string }>;
	readStats: () => Promise<Record<string, unknown>>;
	readRss: () => number | null;
	readModules?: () => Promise<string[]>;
	abandon?: (module: string) => Promise<void>;
	/** waits for a restarted site to serve again; the default waits 20 s, the measured cold start */
	warm?: () => Promise<void>;
	bounds: ChunkBounds;
	now?: () => number;
}): Promise<{ enabled: string[]; failures: { module: string; error: string }[] }> {
	const now = input.now ?? Date.now;
	const { bounds } = input;
	const queue = topoOrder(
		bounds.reverse ? [...input.modules].reverse() : input.modules,
		input.depsOf
	);
	const front: string[][] = [];
	const done = new Set<string>();
	const enabled: string[] = [];
	const failures: { module: string; error: string }[] = [];
	const timed = async <T>(run: () => Promise<T>): Promise<T> => {
		const t = now();
		try {
			return await run();
		} finally {
			phaseMarks.enable += now() - t;
		}
	};
	let size = bounds.start;
	let singles = false;
	let failedRow = 0;
	let index = 0;
	while (front.length > 0 || queue.length > 0) {
		const chunk = (front.shift() ?? queue.splice(0, singles ? 1 : size)).filter(
			(m) => !done.has(m)
		);
		if (chunk.length === 0) continue;
		index++;
		const started = now();
		const before = chunkPoint(await input.readStats());
		const acc: ChunkAcc = {
			posts: 0,
			slices: 0,
			pages: 0,
			faults: 0,
			bytes: 0,
			rows: 0,
			phases: {},
			rss: null,
			cutPeakBytes: before.cutPeakBytes,
			frames: before.frames
		};
		const polled = async (got: Answer) => {
			acc.posts++;
			absorb(acc, got.json);
			const rss = input.readRss();
			if (rss !== null) acc.rss = acc.rss === null ? rss : Math.max(acc.rss, rss);
			const stats = chunkPoint(await input.readStats());
			acc.cutPeakBytes = Math.max(acc.cutPeakBytes, stats.cutPeakBytes);
			acc.frames = Math.max(acc.frames, stats.frames);
		};
		const first = chunk[0] as string;
		let got = await timed(() => input.enable(first, chunk.slice(1), polled));
		let coldRetries = 0;
		while (coldRetries < COLD_RETRIES && restartedCold(got, acc.slices)) {
			coldRetries++;
			await (input.warm ?? (() => new Promise<void>((r) => setTimeout(r, COLD_WAIT_MS))))();
			got = await timed(() => input.enable(first, chunk.slice(1), polled));
		}
		const ok = got.json['ok'] === true;
		const memoryError = isMemoryFailure(got.status, got.json);
		const after = chunkPoint(await input.readStats());
		const deltas: Record<string, number> = {};
		for (const k of PRESSURE) deltas[k] = (after.counters[k] ?? 0) - (before.counters[k] ?? 0);
		const decision = nextChunkSize(
			size,
			{
				ok,
				memoryError,
				deltas,
				slices: acc.slices,
				rssMiB: acc.rss
			},
			bounds
		);
		size = decision.size;
		// a reset can land after the commit and take only the reply, so the site is read before a chunk is split
		let committed: string[] = [];
		if (!ok && memoryError && input.readModules) {
			const present = new Set(await input.readModules());
			committed = chunk.filter((m) => present.has(m));
			for (const m of committed) {
				done.add(m);
				enabled.push(m);
			}
		}
		const rest = chunk.filter((m) => !committed.includes(m));
		const resetAfterCommit = !ok && committed.length > 0 && rest.length === 0;
		let verify: string[] = [];
		let splitInto: [string[], string[]] | null = null;
		if (ok) {
			const named = enabledIn(chunk, got.json);
			for (const m of named) {
				done.add(m);
				enabled.push(m);
			}
			// a module the reply does not name was enabled earlier; the single path confirms it
			verify = chunk.filter((m) => !named.includes(m));
		} else if (resetAfterCommit) {
			await input.abandon?.(first);
		} else if (rest.length === 1) {
			verify = rest;
		} else {
			const mid = Math.ceil(rest.length / 2);
			splitInto = [rest.slice(0, mid), rest.slice(mid)];
			front.unshift(...splitInto);
			// the worker keeps one stored job per first name, so a failed chunk's job is dropped before the next
			await input.abandon?.(first);
		}
		failedRow = ok || resetAfterCommit ? 0 : failedRow + 1;
		for (const m of verify) {
			const on = await timed(() => input.single(m));
			if (on.ok) {
				done.add(m);
				enabled.push(m);
			} else failures.push({ module: m, error: on.error });
		}
		if (failedRow >= 6 && !singles) {
			singles = true;
			queue.unshift(...front.splice(0).flat());
		}
		const wallMs = now() - started;
		const extensions = input.readModules ? await input.readModules() : null;
		const record: ChunkRecord = {
			index,
			size: chunk.length,
			modules: chunk,
			startedAt: new Date(started).toISOString(),
			wallMs,
			posts: acc.posts,
			slices: acc.slices,
			pages: acc.pages,
			faults: acc.faults,
			bytes: acc.bytes,
			rows: acc.rows,
			phases: acc.phases,
			before,
			after: { counters: after.counters, cutPeakBytes: acc.cutPeakBytes, frames: acc.frames },
			deltas,
			rssMiBPeak: acc.rss,
			rssMeter: RSS_METER,
			ok,
			reason: ok
				? null
				: (replyText(got.json) || `no reason in the reply, status ${got.status}`).slice(
						0,
						240
					),
			nextSize: size,
			decision: resetAfterCommit ? 'reset after commit' : decision.reason,
			splitInto,
			extensions,
			notNamed: ok ? verify : [],
			...(coldRetries > 0 ? { coldRetries } : {}),
			...(committed.length > 0 ? { committed } : {})
		};
		chunkTrace.push(record);
		console.error(`[lane-chunk] ${JSON.stringify(record)}`);
	}
	return { enabled, failures };
}

// #endregion

/**
 * Delivers a module-shaped repository: the registry packages its composer file and info files name,
 * then each module uploaded and enabled with the dependencies the installer asks for. Failures are
 * collected so one verdict can say how many of the suite's modules landed.
 */
async function deliverModules(
	site: Local,
	dir: string,
	modules: string[],
	drangler: string,
	revive: () => Promise<void>,
	supplied: Record<string, string> = {},
	stability?: string,
	forced: string[] = [],
	anachron?: string
): Promise<{ failures: string[]; enabled: string[] }> {
	const failures: string[] = [];
	const wanted = { ...supplied, ...composerRequires(dir), ...infoRequires(dir, modules) };
	for (const [pkg, constraint] of Object.entries(wanted)) {
		console.error(`[${dir}] registry install ${pkg} ${constraint}`);
		const got = await installWithDeps(
			site,
			pkg,
			constraint,
			stability,
			composerReplaces(dir),
			new Set(forced)
		);
		if (got['ok'] !== true)
			failures.push(
				`installing ${pkg} ${constraint} from the registry failed: ${installFailure(got)}`
			);
	}
	if (Object.keys(wanted).length > 0) await revive();
	const timedRevive = async () => {
		const t = Date.now();
		await revive();
		phaseMarks.revive += Date.now() - t;
	};
	const enable = enabler(site, timedRevive);
	const reg: Registry = {
		vendors: [...new Set(Object.keys(wanted).map((n) => n.split('/')[0] as string))],
		tried: new Set()
	};
	// all uploads come before the first enable, so no enable's rebuild job is open during one
	const dirs = new Map<string, string>();
	const stagedModules: { module: string; staged: StagedModule }[] = [];
	for (const module of modules) {
		const at = moduleDir(dir, module);
		if (at === null) {
			failures.push(`${module}.info.yml is not in the repository at this commit`);
			continue;
		}
		dirs.set(module, at);
		let staged: StagedModule;
		const staging = Date.now();
		try {
			staged =
				anachron === undefined
					? { dir: at, changed: [], syntax: [], refusals: [], cleanup: () => undefined }
					: stageModule(anachron, at);
		} catch (e) {
			failures.push(`${module}: ${e instanceof Error ? e.message : String(e)}`);
			continue;
		} finally {
			phaseMarks.stage += Date.now() - staging;
		}
		if (anachron !== undefined)
			console.error(
				`[${module}] return types added in ${staged.changed.length} files, ${staged.refusals.length} methods refused`
			);
		stagedModules.push({ module, staged });
	}
	const ready: string[] = [];
	const defer = deferVerify();
	for (const [i, { module, staged }] of stagedModules.entries()) {
		const skipVerify = defer && i < stagedModules.length - 1;
		const send = () =>
			spawnSync('bun', uploadArgs(drangler, staged.dir, site, skipVerify), {
				encoding: 'utf8',
				timeout: 600_000
			});
		// a rebuild job left open answers an upload as busy
		const started = Date.now();
		const upload = await untilNotBusy(send, site);
		const ms = Date.now() - started;
		phaseMarks.upload += ms;
		uploadMarks.push({ module, ms, deferred: skipVerify });
		staged.cleanup();
		if (upload.status !== 0) {
			failures.push(
				`drangler modify upload of ${module} failed: ${(upload.stderr || upload.stdout).slice(0, 240)}${defer && !skipVerify ? '; the earlier uploads of this batch were not verified' : ''}`
			);
			continue;
		}
		ready.push(module);
	}
	const chunks = await enableInChunks({
		modules: ready,
		depsOf: (module) => infoDepends(dir, module),
		enable,
		single: (module) => enableWithDeps(enable, site, module, reg),
		readStats: async () => (await site.owned('/serve-stats')).json,
		readRss: workerdRssMiB,
		readModules: () => readEnabledModules(site),
		abandon: async (module) => {
			await site.owned(`/enable?module=${encodeURIComponent(module)}&abandon=1`, {
				method: 'POST'
			});
		},
		bounds: chunkBounds()
	});
	for (const f of chunks.failures)
		failures.push(withConfigMismatch(f.error, dirs.get(f.module) ?? dir));
	console.error(`[lane-phase] ${JSON.stringify(phaseMarks)}`);
	return { failures, enabled: chunks.enabled };
}

/** names the module's own files when an enable was refused for a config name that differs from its id */
export function withConfigMismatch(error: string, moduleDir: string): string {
	if (!/does not match the ID/.test(error)) return error;
	const bad = configIdMismatches(moduleDir);
	if (bad.length === 0) return error;
	return `${error}; ${bad.length} config files carry an id that differs from their file name (${bad[0]?.file} has id ${bad[0]?.id}), which core's config installer refuses`;
}

/** the routes a module suite declares, for a workflow check when the corpus names none */
function derivedChecks(dir: string, modules: string[]): string[] {
	const out = new Set<string>();
	for (const module of modules) {
		const at = moduleDir(dir, module);
		const file = at && join(at, `${module}.routing.yml`);
		if (file && existsSync(file))
			for (const p of routePaths(readFileSync(file, 'utf8'))) out.add(p);
	}
	return [...out];
}

// #endregion

// #region delivering a project, and the capability rows every repository shares

/** why an `/install` answer was not ok, from the answer alone */
function installFailure(json: Record<string, unknown>): string {
	const failed = ((json['installed'] ?? []) as Record<string, unknown>[]).filter(
		(one) => one['ok'] !== true
	);
	const why = failed
		.map(
			(one) =>
				`${String(one['name'])}: ${String(one['error'] ?? one['refused'] ?? 'refused')}`
		)
		.join('; ');
	const conflicts = ((json['conflicts'] ?? []) as Record<string, unknown>[])
		.map((c) =>
			String(
				c['detail'] ?? `${String(c['package'] ?? c['requires'])}: ${String(c['reason'])}`
			)
		)
		.join('; ');
	const refused =
		json['refused'] !== undefined ? `refused ${String(json['refused'])}: ${conflicts}` : '';
	return (why || refused || String(json['error'] ?? JSON.stringify(json))).slice(0, 2000);
}

/**
 * What is still missing from one install failure once the whole delivery has run, or null.
 *
 * A package capped or refused under one requirer is often delivered later by its own lock entry
 * (Open Y's `twig_tweak`), and a drupal.org module the site never enables cannot break it, so
 * both are dropped. Anything the line does not name as `vendor/package: reason` is kept.
 */
export function unresolvedFailure(
	line: string,
	held: ReadonlySet<string>,
	enabled: ReadonlySet<string> | undefined
): string | null {
	const m = /^(\S+) (\S*): ([\s\S]*)$/.exec(line);
	if (!m) return line;
	const left = m[3]!.split('; ').filter((part) => {
		const name = /^([a-z0-9_.-]+\/[a-z0-9_.-]+): /.exec(part)?.[1];
		if (name === undefined) return true;
		// a drupal-library lands at libraries/<name>, whichever vendor published it
		if (held.has(name) || held.has(`lib:${name.split('/')[1]}`)) return false;
		const module = /^drupal\/([a-z0-9_]+)$/.exec(name)?.[1];
		return !(module !== undefined && enabled !== undefined && !enabled.has(module));
	});
	return left.length === 0 ? null : `${m[1]} ${m[2]}: ${left.join('; ')}`;
}

/** the id of the newest node of a type carrying a title, read through the diagnostics SQL route */
async function newestNode(site: Local, type: string, title: string): Promise<string | undefined> {
	const q = `SELECT nid FROM node_field_data WHERE type = '${type.replace(/[^a-z0-9_]/g, '')}' AND title = '${title.replace(/'/g, "''")}' ORDER BY nid DESC LIMIT 1`;
	const got = await site.owned(`/sql?q=${encodeURIComponent(q)}`);
	const nid = (got.json['rows'] as { nid?: number }[] | undefined)?.[0]?.nid;
	return nid === undefined ? undefined : String(nid);
}

/** the module names, in stored order, of a serialized core.extension value */
export function moduleNamesOf(serialized: string): string[] {
	const at = serialized.indexOf('s:6:"module";a:');
	if (at < 0) return [];
	const open = serialized.indexOf('{', at);
	const close = serialized.indexOf('}', open);
	if (open < 0 || close < 0) return [];
	return [...serialized.slice(open, close).matchAll(/s:\d+:"([^"]+)";i:-?\d+;/g)].map(
		(m) => m[1] as string
	);
}

/** the sha1 of a stored value, which is how two runs' configuration rows are compared */
export function sha1(text: string): string {
	return createHash('sha1').update(text).digest('hex');
}

/** what a site holds once its modules are enabled, for comparing a grouped run with a single one */
export type SiteDigest = {
	modules: string[];
	config: Record<string, string>;
	tables: Record<string, number>;
	cfw: Record<string, string>;
	/** the stored value of each configuration row, so a differing hash can be read as a difference */
	configData: Record<string, string>;
	/** each row's hash with its uuids masked, since a uuid is random per creation */
	configMasked: Record<string, string>;
};

/** a stored value with every serialized 36-character uuid replaced, for comparing two sites */
export function maskUuids(data: string): string {
	return data.replace(
		/s:36:"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g,
		's:36:"UUID"'
	);
}

/** how two site digests differ; `configMasked` is what is left once uuids are ignored */
export type DigestDiff = {
	modules: boolean;
	tables: string[];
	cfw: string[];
	config: string[];
	configMasked: string[];
	onlyA: string[];
	onlyB: string[];
};

const differing = <T>(a: Record<string, T>, b: Record<string, T>) =>
	Object.keys(a)
		.filter((k) => k in b && a[k] !== b[k])
		.sort();

export function diffDigests(a: SiteDigest, b: SiteDigest): DigestDiff {
	const names = (x: Record<string, unknown>) => Object.keys(x);
	return {
		modules: JSON.stringify([...a.modules].sort()) === JSON.stringify([...b.modules].sort()),
		tables: differing(a.tables, b.tables),
		cfw: differing(a.cfw, b.cfw),
		config: differing(a.config, b.config),
		configMasked: differing(a.configMasked, b.configMasked),
		onlyA: names(a.config)
			.filter((k) => !(k in b.config))
			.sort(),
		onlyB: names(b.config)
			.filter((k) => !(k in a.config))
			.sort()
	};
}

async function sqlRows(site: Pick<Local, 'owned'>, q: string): Promise<Record<string, unknown>[]> {
	const got = await site.owned(`/sql?q=${encodeURIComponent(q)}`);
	return Array.isArray(got.json['rows']) ? (got.json['rows'] as Record<string, unknown>[]) : [];
}

/** the enabled modules of a site, read from its core.extension row */
export async function readEnabledModules(site: Pick<Local, 'owned'>): Promise<string[]> {
	const rows = await sqlRows(site, "SELECT data FROM config WHERE name = 'core.extension'");
	return moduleNamesOf(String(rows[0]?.['data'] ?? ''));
}

/** worker tables that hold files, pages or checkpoints, which a digest leaves out */
const CFW_DIGEST_SKIP = /file|page|capsule|epoch|frame|blob|chunk/;

/** the module list, a hash per configuration row and a row count per table */
export async function readSiteDigest(site: Pick<Local, 'owned'>): Promise<SiteDigest> {
	const modules = await readEnabledModules(site);
	const config: Record<string, string> = {};
	const configData: Record<string, string> = {};
	const configMasked: Record<string, string> = {};
	for (let offset = 0; ; offset += 100) {
		const rows = await sqlRows(
			site,
			`SELECT name, data FROM config ORDER BY name LIMIT 100 OFFSET ${offset}`
		);
		for (const r of rows) {
			config[String(r['name'])] = sha1(String(r['data']));
			configData[String(r['name'])] = String(r['data']);
			configMasked[String(r['name'])] = sha1(maskUuids(String(r['data'])));
		}
		if (rows.length < 100) break;
	}
	const names = (
		await sqlRows(site, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
	).map((r) => String(r['name']));
	const tables: Record<string, number> = {};
	for (let i = 0; i < names.length; i += 40) {
		const batch = names
			.slice(i, i + 40)
			.filter((n) => /^[A-Za-z0-9_]+$/.test(n))
			.map((n) => `SELECT '${n}' AS t, count(*) AS n FROM "${n}"`)
			.join(' UNION ALL ');
		if (batch === '') continue;
		for (const r of await sqlRows(site, batch)) tables[String(r['t'])] = Number(r['n']);
	}
	// the worker's own small state tables, which can differ without Drupal noticing
	const cfw: Record<string, string> = {};
	for (const [name, count] of Object.entries(tables)) {
		if (!name.startsWith('cfw_') || count < 1 || count > 500 || CFW_DIGEST_SKIP.test(name))
			continue;
		const rows = await sqlRows(site, `SELECT * FROM "${name}" ORDER BY rowid`);
		cfw[name] = sha1(JSON.stringify(rows));
	}
	return { modules, config, tables, cfw, configData, configMasked };
}

/** where each delivered library landed, which is what a library lookup has to search */
export const LIBRARY_PATHS_SQL =
	"SELECT package, min(substr(path, 1, 70)) AS path, count(*) AS files FROM cfw_module_file WHERE package LIKE 'lib\\_%' ESCAPE '\\' GROUP BY package";

/** every package the site holds code or an autoload root for */
export const HELD_PACKAGES_SQL =
	"SELECT group_concat(package, '|') AS v FROM (SELECT DISTINCT package FROM cfw_module_file UNION SELECT package FROM cfw_package_autoload UNION SELECT DISTINCT 'lib:' || substr(path, 11, instr(substr(path, 11), '/') - 1) FROM cfw_module_file WHERE path LIKE 'libraries/%/%')";

/** one reply of the `/enable` route, kept whole so the cost of each step can be read afterwards */
export type EnableStep = {
	module: string;
	status: number;
	clientMs: number;
	body: Record<string, unknown>;
};

/** every `/enable` reply of the run, stepped enables included */
export const enableSteps: EnableStep[] = [];

/**
 * Waits while a rebuild job is open, which refuses /enable with a 409 and holds routes at 503.
 * Reads the job only: /rebuild-state first, and /serve-stats on a deploy that has no such route.
 * An owner page such as /user/login also answers its loading page while an enable's own continuation is open,
 * and only the lane's next /enable poll closes that, so waiting on it would never end. A rebuild
 * job clears itself through alarms. Gives up quietly after `maxMs`, and loudly once the job has
 * read the same for `stallPolls` polls in a row, which means nothing is running it.
 */
export async function awaitRebuild(
	site: Pick<Local, 'owned'>,
	maxMs = 20 * 60_000,
	sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
	stallPolls = 36
): Promise<number> {
	type StatsReply = { rebuild?: { job?: unknown } };
	const until = Date.now() + maxMs;
	let waited = 0;
	let narrow = true;
	let seen = '';
	let same = 0;
	while (Date.now() < until) {
		let job: unknown;
		if (narrow) {
			// an older deploy answers a page or a 404 here, which carries no rebuild field
			const reply = (await site.owned('/rebuild-state')).json as StatsReply | undefined;
			narrow = reply?.rebuild !== undefined;
			job = reply?.rebuild?.job;
		}
		if (!narrow)
			job = ((await site.owned('/serve-stats')).json as StatsReply | undefined)?.rebuild?.job;
		if (job == null) break;
		const now = JSON.stringify(job);
		same = now === seen ? same + 1 : 0;
		seen = now;
		if (same >= stallPolls) {
			console.error(
				`[lane] stuck: the rebuild job has not moved in ${same * 5}s: ${now.slice(0, 400)}`
			);
			break;
		}
		waited++;
		await sleep(5_000);
	}
	if (waited > 0) console.error(`[lane] waited ${waited * 5}s for a rebuild job to finish`);
	return waited;
}

/**
 * Waits while the renders hold on the step slot (`held` on /rebuild-state: a claim or a flush, or a
 * container job while no usable container is stored; see `renderHeld`). {@link awaitRebuild} reads
 * only `rebuild.job`, which a cut enable never sets, so the rows after an install need this one.
 * Gives up after `maxMs` and names the job still in the slot, which the caller fails the rows with.
 */
export async function awaitSlotClear(
	site: Pick<Local, 'owned'>,
	maxMs = 20 * 60_000,
	sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<{ waitedMs: number; open?: string }> {
	type SlotReply = { held?: unknown; stepSlot?: { name?: unknown } | null };
	const started = Date.now();
	const until = started + maxMs;
	let open: string | undefined;
	while (Date.now() < until) {
		const reply = (await site.owned('/rebuild-state')).json as SlotReply | undefined;
		if (reply?.held !== true) return { waitedMs: Date.now() - started };
		open = String(reply.stepSlot?.name ?? 'unnamed job');
		await sleep(5_000);
	}
	return { waitedMs: Date.now() - started, open };
}

/**
 * Settles what an install leaves owed before the rows run. An install that drops the compiled
 * container keeps its rows: renders serve them while the alarm rebuilds after the quiet window. A
 * site with no container rows has nothing to serve, so the owner starts the rebuild here, as the
 * first render would, and then waits as {@link awaitSlotClear} does.
 */
export async function awaitInstallSettled(
	site: Local,
	sleep?: (ms: number) => Promise<unknown>
): Promise<{ waitedMs: number; open?: string }> {
	if ((await bakedRowsOf(site)).length === 0) await site.owned('/__rebuild', { method: 'POST' });
	return awaitSlotClear(site, undefined, sleep);
}

/** an upload answer worth asking again: the site is busy, or the connection to it failed on the way */
export const RETRYABLE_UPLOAD =
	/busy|EPROTO|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|TLS handshake|fetch failed/;

/** the wait before the nth retry of a busy answer: 2, 4, 8, 16 s, then 30 s */
export function busyBackoffMs(held: number): number {
	return Math.min(30_000, 2_000 * 2 ** held);
}

/**
 * Runs a drangler call and, while it answers `busy`, waits for any open rebuild job and backs off
 * before asking again, at most `limit` times. The final answer is returned whatever it says.
 */
export async function untilNotBusy<
	T extends { status: number | null; stderr: string; stdout: string }
>(
	send: () => T | Promise<T>,
	site: Pick<Local, 'owned'>,
	sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
	limit = 5
): Promise<T> {
	await awaitRebuild(site, undefined, sleep);
	let answer = await send();
	for (
		let held = 0;
		held < limit && answer.status !== 0 && RETRYABLE_UPLOAD.test(answer.stderr + answer.stdout);
		held++
	) {
		await awaitRebuild(site, undefined, sleep);
		await sleep(busyBackoffMs(held));
		answer = await send();
	}
	return answer;
}

/** whether every upload but the last skips the site's boot verify; the last one verifies the whole batch */
export function deferVerify(env: NodeJS.ProcessEnv = process.env): boolean {
	return env['CORPUS_DEFER_VERIFY'] !== '0';
}

/** the arguments of one `drangler modify upload`; `skipVerify` adds `--defer-verify` */
export function uploadArgs(
	drangler: string,
	dir: string,
	site: { origin: string; owner: string },
	skipVerify: boolean
): string[] {
	return [
		drangler,
		'modify',
		'upload',
		'--dir',
		dir,
		'--site',
		site.origin,
		'--token',
		site.owner,
		'--yes',
		'--json',
		'--timeout',
		UPLOAD_REQUEST_TIMEOUT_MS,
		...(skipVerify ? ['--defer-verify'] : [])
	];
}

/** how long each module's upload took, from the spawn to the answer, including busy waits */
export const uploadMarks: { module: string; ms: number; deferred: boolean }[] = [];

/** `/enable` with the restarts the local worker needs, since it never collects the interpreters a drop leaves */
export function enabler(site: Pick<Local, 'owned'>, revive: () => Promise<void>) {
	let sinceBoot = 0;
	const post = async (module: string, withModules?: string[]) => {
		const path = `/enable?module=${encodeURIComponent(module)}${
			withModules?.length
				? `&with=${withModules.map((m) => encodeURIComponent(m)).join(',')}`
				: ''
		}`;
		const started = Date.now();
		let got = await site.owned(path, { method: 'POST' });
		for (
			let held = 0;
			held < 5 &&
			((got.status === 503 && got.json['error'] === 'rebuilding') ||
				(got.status === 409 && /rebuild job is open/.test(String(got.json['error']))));
			held++
		) {
			const waiting = Date.now();
			await awaitRebuild(site);
			phaseMarks.awaitRebuild += Date.now() - waiting;
			got = await site.owned(path, { method: 'POST' });
		}
		if (enableSteps.length < 500)
			enableSteps.push({
				module,
				status: got.status,
				clientMs: Date.now() - started,
				body: got.json
			});
		sinceBoot++;
		return got;
	};
	return async (
		module: string,
		withModules?: string[],
		polled?: (got: Answer) => Promise<void>
	) => {
		const once = async () => {
			const got = await post(module, withModules);
			await polled?.(got);
			return got;
		};
		let got = await once();
		for (
			let tries = 0;
			tries < 3 && (got.json['retry'] === true || got.status === 0);
			tries++
		) {
			if (got.status === 0) {
				await revive();
				sinceBoot = 0;
			}
			got = await once();
		}
		// a stepped enable answers 202 until its last step commits; a list takes more steps
		const cap = withModules === undefined ? 100 : 400;
		for (
			let polls = 0;
			polls < cap && (got.json['done'] === false || got.json['retry'] === true);
			polls++
		)
			got = await once();
		// after the enable, not before the next one: the renders that follow boot beside the drop too
		if (sinceBoot >= REVIVE_EVERY) {
			await revive();
			sinceBoot = 0;
		}
		return got;
	};
}

/** set by an anachron run, whose packages conflict with the shipped core by design */
let forceInstalls = false;

/** the rows a partial run drives for the repository in hand; undefined drives every row */
let rowSelection: ReadonlySet<string> | undefined;

/** the kept state directory a `--resume` run boots on, which skips the install and the claim */
let resumeStateDir: string | undefined;

/** whether a row is driven and recorded by this run */
const wants = (row: string): boolean => rowSelection === undefined || rowSelection.has(row);

/** the repositories to retry a package with when no registry had it and the lock defines it */
export function inlineRetry(
	plan: ProjectPlan,
	pkg: string,
	failure: string
): Repository[] | undefined {
	const definition = plan.inline?.[pkg];
	if (!definition || !/metadata 404|no version of \S+ matches/.test(failure)) return undefined;
	return [...(plan.repositories ?? []), { type: 'package', name: pkg, definition }];
}

/** how a `/install-lock` answer reported a project's composer patches */
export type PatchReport = {
	applied: number;
	failed: { package: string; description: string; reason: string }[];
	skipped: { package: string; description: string; reason: string }[];
	notNeeded?: { package: string; description: string; reason: string; whole?: boolean }[];
};

/** what installing a plan's packages came to */
export type InstallOutcome = {
	packages: number;
	failures: string[];
	patches?: PatchReport;
	/** lock packages the body leaves out: the route skips them, or the plan does not need them */
	dropped?: number;
	/** why a project with a lock and patches went through `/install?deps=1` instead */
	lockRefused?: string;
};

/** the `/install-lock` body a plan sends, with the packages it names kept within the route's cap */
export type LockBody = {
	packages: Record<string, unknown>[];
	'packages-dev': never[];
	patches: Record<string, LockPatch[]>;
};

const lockEntry = (raw: Record<string, unknown>): LockEntry => ({
	name: String(raw['name']),
	version: String(raw['version']),
	type: String(raw['type'] ?? 'library'),
	digest: '',
	raw
});

/**
 * The lock a plan sends and the packages it leaves out, or why the lock route cannot take it.
 *
 * A lock within the cap goes whole. A larger one keeps the plan's roots and the packages they
 * require through the lock, minus those the route skips anyway (`skipReason`), and drupal/core.
 * Patches for a package left out are not sent, and the caller counts them.
 */
export function lockBody(
	plan: ProjectPlan,
	shipped: ShippedPack
): { body: LockBody; dropped: number } | { refused: string } {
	const lock = plan.lockInstall;
	if (lock === undefined) return { refused: 'no patches.lock.json beside the composer.lock' };
	const byName = new Map(lock.packages.map((p) => [String(p['name']), p]));
	if (!byName.has('drupal/core')) return { refused: 'the lock names no drupal/core' };
	let kept = lock.packages;
	if (lock.packages.length > LOCK_PACKAGE_CAP) {
		const reached = new Set<string>();
		const visit = (name: string) => {
			const raw = byName.get(name);
			if (reached.has(name) || raw === undefined) return;
			reached.add(name);
			for (const dep of Object.keys((raw['require'] ?? {}) as Record<string, string>))
				visit(dep);
		};
		Object.keys(plan.packages).forEach(visit);
		visit('drupal/core');
		kept = lock.packages.filter((raw) => {
			const name = String(raw['name']);
			return (
				reached.has(name) &&
				(name === 'drupal/core' || skipReason(lockEntry(raw), shipped) === undefined)
			);
		});
		if (kept.length > LOCK_PACKAGE_CAP) {
			return {
				refused: `the plan needs ${kept.length} lock packages and one install takes ${LOCK_PACKAGE_CAP}`
			};
		}
	}
	const names = new Set(kept.map((p) => String(p['name'])));
	const patches = Object.fromEntries(
		Object.entries(lock.patches).filter(([name]) => names.has(name))
	);
	const listed = Object.values(patches);
	const total = listed.reduce((n, l) => n + l.length, 0);
	if (total > LOCK_PATCH_CAP || listed.some((l) => l.length > PACKAGE_PATCH_CAP)) {
		return { refused: `the lock names more patches than one install takes` };
	}
	const body: LockBody = { packages: kept, 'packages-dev': [], patches };
	const bytes = Buffer.byteLength(JSON.stringify(body));
	if (bytes > DEFAULT_MAX_BODY_BYTES) {
		return {
			refused: `the lock body is ${bytes} bytes and one request takes ${DEFAULT_MAX_BODY_BYTES}`
		};
	}
	return { body, dropped: lock.packages.length - kept.length };
}

/** true when the last three windows answered the same cursor, so a retry is not moving the install on */
export function lockStalled(cursors: readonly number[]): boolean {
	const last = cursors.slice(-3);
	return last.length === 3 && last.every((c) => c === last[0]);
}

/** a `/install-lock` answer's patch report, or undefined when the route answered without one */
function patchReportOf(raw: unknown): PatchReport | undefined {
	if (raw === null || typeof raw !== 'object') return undefined;
	const report = raw as Partial<PatchReport>;
	if (typeof report.applied !== 'number' || !Array.isArray(report.failed)) return undefined;
	if (!Array.isArray(report.skipped)) return undefined;
	return report as PatchReport;
}

/** an install row's note: the parts capped at 1500 characters, and the patch report whole after them */
export function installNote(parts: string[], patches: string): string {
	return [parts.filter(Boolean).join('; ').slice(0, 1500), patches].filter(Boolean).join('; ');
}

/**
 * The install row's note for a lock install's patches, and whether they leave the row degraded.
 *
 * A failed patch does not fail the row: the package installed without it, and the note says so.
 * `planned` is the project's own count; patches the answer never reached count as not sent.
 * A hunk on a file the mount does not ship is not needed, so it neither counts as degraded nor as
 * unaccounted.
 */
export function patchNote(
	report: PatchReport,
	planned: number
): { note: string; degraded: boolean } {
	const whole = report.notNeeded?.filter((n) => n.whole === true).length ?? 0;
	const partial = (report.notNeeded?.length ?? 0) - whole;
	const unaccounted = Math.max(
		0,
		planned - report.applied - report.failed.length - report.skipped.length - whole
	);
	const parts = [
		`patches: ${report.applied} applied, ${report.failed.length} failed, ${report.skipped.length} skipped, ${whole} not needed (not shipped)${partial > 0 ? `, ${partial} with unshipped hunks left out` : ''}`
	];
	if (report.failed.length > 0) {
		const named = report.failed.map((f) => `${f.package} "${f.description}" (${f.reason})`);
		parts.push(`failed: ${named.join(' | ')}`);
	}
	if (unaccounted > 0) parts.push(`${unaccounted} not sent or not reached`);
	return {
		note: parts.join('; '),
		degraded: report.failed.length + report.skipped.length + unaccounted > 0
	};
}

/** the lock in windows through `/install-lock`, until the route answers done or stops moving */
async function installFromLock(site: Local, body: LockBody): Promise<InstallOutcome> {
	const cursors: number[] = [];
	let cursor = 0;
	let answer: Record<string, unknown> = {};
	let stopped = '';
	// a window answers the packages it reached; one that fails holds the cursor, so the walk ends here
	for (let window = 0; window < body.packages.length + 3; window++) {
		const got = await site.owned('/install-lock', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...body, cursor })
		});
		if (got.status !== 200 && got.status !== 502) {
			stopped = `answered ${got.status}: ${String(got.json['error'] ?? '').slice(0, 200)}`;
			break;
		}
		answer = got.json;
		if (answer['done'] === true) break;
		cursor = Number(answer['cursor']);
		cursors.push(cursor);
		if (lockStalled(cursors)) {
			stopped = `no progress past package ${cursor} of ${body.packages.length}`;
			break;
		}
	}
	const failed = Array.isArray(answer['failed']) ? answer['failed'] : [];
	const failures = (failed as { name: string; version: string; error: string }[]).map(
		(f) => `${f.name} ${f.version}: ${f.error}`
	);
	if (stopped !== '') failures.push(`lock install ${stopped}`);
	const installed = Array.isArray(answer['installed']) ? answer['installed'].length : 0;
	return { packages: installed, failures, patches: patchReportOf(answer['patches']) };
}

/** the lock's own package metadata the worker reads, from the pack's root composer.lock */
function shippedFromRoot(): ShippedPack {
	const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'composer.lock'), 'utf8');
	return shippedLock(JSON.parse(text));
}

/**
 * The registry packages of a plan: one `/install-lock` for a project with a lock and a
 * patches.lock.json, otherwise each package through `/install?deps=1`.
 */
async function installPackages(site: Local, plan: ProjectPlan): Promise<InstallOutcome> {
	const planned = lockBody(plan, shippedFromRoot());
	if ('body' in planned) {
		return { ...(await installFromLock(site, planned.body)), dropped: planned.dropped };
	}
	const outcome = await installEachPackage(site, plan);
	return plan.lockInstall === undefined ? outcome : { ...outcome, lockRefused: planned.refused };
}

/** each locked package through `/install?deps=1`, in the order the plan lists them */
async function installEachPackage(
	site: Local,
	plan: ProjectPlan
): Promise<{ packages: number; failures: string[] }> {
	const failures: string[] = [];
	let packages = 0;
	for (const [pkg, version] of Object.entries(plan.packages)) {
		const install = (repositories?: readonly Repository[]) =>
			installWithDeps(
				site,
				pkg,
				version || null,
				plan.stability,
				undefined,
				forceInstalls ? 'all' : undefined,
				repositories
			);
		// resumed past the per-call package cap, which a distribution's tree (Open Y) exceeds
		const got = { json: await install(plan.repositories) };
		const again =
			got.json['ok'] === true ? undefined : inlineRetry(plan, pkg, installFailure(got.json));
		if (again) got.json = await install(again);
		if (got.json['refused'] === 'not-found' || got.json['refused'] === 'unverifiable') {
			const why = await site.owned(
				`/installable?module=${encodeURIComponent(pkg)}${version ? `&version=${encodeURIComponent(version)}` : ''}`
			);
			got.json['conflicts'] = [{ package: pkg, reason: String(why.json['note'] ?? '') }];
		}
		console.log(
			`  install ${pkg} ${version}: ${got.json['ok'] === true ? 'ok' : installFailure(got.json).slice(0, 120)}`
		);
		if (got.json['ok'] === true) packages++;
		else failures.push(`${pkg} ${version}: ${installFailure(got.json)}`);
	}
	return { packages, failures };
}

/** the module and theme names in a serialized core.extension */
export function extensionNames(serialized: string): Set<string> {
	return new Set(
		[...serialized.matchAll(/s:\d+:"([a-z0-9_]+)";i:-?\d+;/g)].map((m) => m[1] as string)
	);
}

/** the packages a site holds that carry Drupal code, with core, its bundles and its scaffold left out */
export function deliveredPackages(names: readonly string[]): string[] {
	return [
		...new Set(
			names.filter(
				(n) => n.includes('/') && !/^drupal\/core(?:-|$)|recommended|scaffold/.test(n)
			)
		)
	].sort();
}

/** the machine names of the modules, themes and profiles an uploaded tree declares, tests excluded */
export function declaredNames(paths: readonly string[]): string[] {
	return [
		...new Set(
			paths
				.filter((p) => !/(^|\/)tests?\//.test(p))
				.map((p) => /([a-z0-9_]+)\.info\.yml$/.exec(p)?.[1])
				.filter((n): n is string => n !== undefined)
		)
	].sort();
}

/** what the lane delivered, read from the site's own file table rather than inferred from the plan */
export const DELIVERED_PACKAGES_SQL =
	"SELECT group_concat(package, '|') AS v FROM (SELECT DISTINCT package FROM cfw_module_file WHERE package LIKE '%/%' AND (path LIKE 'modules/contrib/%' OR path LIKE 'themes/contrib/%' OR path LIKE 'profiles/contrib/%'))";
export const DELIVERED_CUSTOM_SQL =
	"SELECT group_concat(path, '|') AS v FROM cfw_module_file WHERE package NOT LIKE '%/%' AND path LIKE '%.info.yml'";

async function readDelivered(site: Local): Promise<{ packages: string[]; custom: string[] }> {
	const one = async (q: string) => {
		const got = await site.owned(`/sql?q=${encodeURIComponent(q)}`);
		return String((got.json['rows'] as { v?: string }[] | undefined)?.[0]?.v ?? '');
	};
	return {
		packages: deliveredPackages((await one(DELIVERED_PACKAGES_SQL)).split('|').filter(Boolean)),
		custom: declaredNames((await one(DELIVERED_CUSTOM_SQL)).split('|').filter(Boolean))
	};
}

/** what each driven site was delivered, keyed by fixture */
const deliveredBy = new Map<string, { packages: string[]; custom: string[] }>();

/** what each driven site enabled when its run ended, keyed by fixture */
const enabledBy = new Map<string, string[]>();

/** every module and theme a Drupal database's core.extension enables */
export function enabledExtensions(db: string): Set<string> {
	// not readOnly: under bun a read-only open of a WAL database with no -shm file cannot create one
	const conn = new DatabaseSync(db);
	try {
		const row = conn.prepare("SELECT data FROM config WHERE name = 'core.extension'").get() as
			{ data?: Uint8Array | string } | undefined;
		return extensionNames(
			typeof row?.data === 'string'
				? row.data
				: new TextDecoder().decode(row?.data ?? new Uint8Array())
		);
	} finally {
		conn.close();
	}
}

/**
 * The library directories a repository ships: each directory directly under `libraries/` at the root
 * and under `profiles/<name>/libraries/`. Each one is its own package, which is how drangler
 * detects it; a dot-directory and a directory with no file in it are not libraries.
 */
/** whether a directory holds a file at any depth; an empty library has nothing to upload */
function holdsFile(dir: string): boolean {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const at = join(dir, entry.name);
		if (entry.isDirectory() ? holdsFile(at) : statSync(at).isFile()) return true;
	}
	return false;
}

export function libraryDirs(root: string): string[] {
	const bases = [join(root, 'libraries')];
	const profiles = join(root, 'profiles');
	if (existsSync(profiles))
		for (const name of readdirSync(profiles).sort())
			bases.push(join(profiles, name, 'libraries'));
	const out: string[] = [];
	for (const base of bases) {
		if (!existsSync(base)) continue;
		for (const name of readdirSync(base).sort()) {
			const at = join(base, name);
			if (!name.startsWith('.') && statSync(at).isDirectory() && holdsFile(at)) out.push(at);
		}
	}
	return out;
}

/**
 * The libraries of several trees, each at most once by its path inside its tree. A profile's own
 * clone holds the profile only; its libraries come from the build that made the native site, so
 * the first tree to carry a path wins and the rest add the paths it lacks.
 */
export function libraryDirsFrom(roots: readonly string[]): string[] {
	const seen = new Map<string, string>();
	for (const root of roots)
		for (const dir of libraryDirs(root)) {
			const key = relative(root, dir);
			if (!seen.has(key)) seen.set(key, dir);
		}
	return [...seen.values()];
}

/** what the install row says about the libraries a run delivered; empty when it delivered none */
export function libraryNote(count: number, bytes: number, refused: string[]): string {
	if (count === 0 && refused.length === 0) return '';
	const named = refused.length > 0 ? `; ${refused.length} refused: ${refused.join(', ')}` : '';
	return `${count} libraries delivered (${bytes} bytes)${named}`;
}

/** the reply `drangler modify upload --json` gives, read for what a library row needs */
function uploadReply(stdout: string): {
	error: string | null;
	bytes: number;
	refused: { path: string; why: string }[];
} {
	try {
		const json = JSON.parse(stdout) as {
			error?: unknown;
			bytes?: number;
			refused?: { path: string; why: string }[];
		};
		// drangler's error is not always text
		const error = typeof json.error === 'object' ? JSON.stringify(json.error) : json.error;
		return {
			error: json.error == null ? null : String(error),
			bytes: json.bytes ?? 0,
			refused: json.refused ?? []
		};
	} catch {
		return { error: 'drangler printed no reply', bytes: 0, refused: [] };
	}
}

/** uploads each library as its own package; a refused file is named, since the row has to show it */
async function uploadLibraries(
	site: Local,
	dirs: string[],
	drangler: string
): Promise<{ failures: string[]; note: string }> {
	const failures: string[] = [];
	let count = 0;
	let bytes = 0;
	const refused: string[] = [];
	for (const dir of dirs) {
		const name = basename(dir);
		const sent = await untilNotBusy(
			() =>
				spawnSync(
					'bun',
					[
						drangler,
						'modify',
						'upload',
						'--dir',
						dir,
						'--site',
						site.origin,
						'--token',
						site.owner || 'pw-diagnostics',
						'--yes',
						'--json',
						'--timeout',
						UPLOAD_REQUEST_TIMEOUT_MS
					],
					{ encoding: 'utf8', timeout: 600_000 }
				),
			site
		);
		const reply = uploadReply(sent.stdout);
		if (sent.status !== 0 || reply.error !== null) {
			const said = reply.error ?? (sent.stderr || sent.stdout);
			failures.push(
				`library ${name}: upload failed: ${said.replace(/\s+/g, ' ').slice(-240)}`
			);
			continue;
		}
		count++;
		bytes += reply.bytes;
		for (const r of reply.refused) refused.push(`${name}/${r.path} (${r.why})`);
	}
	return { failures, note: libraryNote(count, bytes, refused) };
}

/**
 * The packages a tree already holds: the pack's own, and the plan's registry packages the install
 * delivered. A flat copy of one of them at modules/custom would redeclare its functions. A lock
 * install that stopped part way names no package, so it counts as delivering none.
 */
function heldPackages(plan: ProjectPlan, install: InstallOutcome): Set<string> {
	const held = new Set(Object.keys(shippedFromRoot().versions));
	if (install.failures.some((f) => f.startsWith('lock install '))) return held;
	for (const name of Object.keys(plan.packages)) {
		if (!install.failures.some((f) => f.startsWith(`${name} `))) held.add(name);
	}
	return held;
}

/** sends the plan's profile and custom code with drangler modify upload, then its libraries */
async function uploadCustom(
	site: Local,
	plan: ProjectPlan,
	drangler: string,
	revive?: () => Promise<void>,
	held: Set<string> = new Set()
): Promise<{ uploaded: number; failures: string[]; libraries?: string; held: number }> {
	const failures: string[] = [];
	let uploaded = 0;
	const own = plan.custom.filter((c) => !held.has(`drupal/${c.name}`));
	// profile last: its services need the modules it depends on mounted
	const ordered = [...own].sort(
		(a, b) => Number(a.name === plan.profile) - Number(b.name === plan.profile)
	);
	for (const code of ordered) {
		const send = () =>
			spawnSync(
				'bun',
				[
					drangler,
					'modify',
					'upload',
					'--dir',
					code.dir,
					'--site',
					site.origin,
					'--token',
					site.owner || 'pw-diagnostics',
					'--yes',
					'--json',
					'--timeout',
					UPLOAD_REQUEST_TIMEOUT_MS
				],
				{ encoding: 'utf8', timeout: 600_000 }
			);
		let up = await untilNotBusy(send, site);
		// a 1,030-blob profile (farmOS) can outlast the local runtime; the blobs already sent stay
		if (up.status !== 0 && revive && lostServer(new Error(up.stderr || up.stdout))) {
			await revive();
			up = send();
		}
		if (up.status === 0) uploaded++;
		else
			failures.push(
				`${code.name}: upload failed: ${(up.stderr || up.stdout).replace(/\s+/g, ' ').slice(-420)}`
			);
	}
	const libs = await uploadLibraries(site, plan.libraries ?? [], drangler);
	failures.push(...libs.failures);
	return { uploaded, failures, libraries: libs.note, held: plan.custom.length - own.length };
}

/**
 * Registry first: each required package goes through `/install?deps=1` at the version the lock
 * resolved, the modules the repository carries are uploaded, and every module the project's own
 * `core.extension` enables is enabled, in passes so a module can wait for its dependency.
 */
async function deliverProject(
	site: Local,
	plan: ProjectPlan,
	drangler: string,
	revive: () => Promise<void>,
	installed?: InstallOutcome,
	uploadedBefore?: { uploaded: number; failures: string[]; libraries?: string; held?: number },
	siteModules?: Set<string>
): Promise<{ state: RowState; note: string; enabled: number; wanted: number }> {
	const done = installed ?? (await installPackages(site, plan));
	// a package whose module the migrated site never enabled cannot break it (drupalx's amazee.io
	// provider needs ext-pgsql), so it is named as skipped rather than counted as a failure
	const unused = siteModules
		? done.failures.filter((f) => {
				const name = /^drupal\/([a-z0-9_]+)/.exec(f)?.[1];
				return name !== undefined && !siteModules.has(name);
			})
		: [];
	const heldRows = await site.owned(`/sql?q=${encodeURIComponent(HELD_PACKAGES_SQL)}`);
	const held = new Set(
		String((heldRows.json['rows'] as { v?: string }[] | undefined)?.[0]?.v ?? '')
			.split('|')
			.filter(Boolean)
	);
	const failures = done.failures
		.filter((f) => !unused.includes(f))
		.map((f) => unresolvedFailure(f, held, siteModules))
		.filter((f): f is string => f !== null);
	const packages = done.packages;
	const sent =
		uploadedBefore ??
		(await uploadCustom(site, plan, drangler, revive, heldPackages(plan, done)));
	const uploaded = sent.uploaded;
	failures.push(...sent.failures);
	const enabled = new Set<string>();
	let pending = [...plan.modules];
	const why = new Map<string, string>();
	const enable = enabler(site, revive);
	for (let pass = 0; pass < 4 && pending.length > 0; pass++) {
		const next: string[] = [];
		for (const module of pending) {
			if (enabled.has(module)) continue;
			const enabledOk = (r: { json: Record<string, unknown> }) =>
				r.json['ok'] === true || r.json['alreadyEnabled'] === true;
			let got = await enable(module);
			let done = enabledOk(got);
			// a refusal that names another module's class is cured by enabling that module first
			const named = done ? null : missingClassModule(String(got.json['throwMessage'] ?? ''));
			if (
				named !== null &&
				named !== module &&
				pending.includes(named) &&
				!enabled.has(named)
			) {
				const first = await enable(named);
				console.log(
					`  enable ${named} (named by the refusal of ${module}): ${enabledOk(first) ? 'ok' : 'refused'}`
				);
				if (enabledOk(first)) {
					enabled.add(named);
					got = await enable(module);
					done = enabledOk(got);
				}
			}
			console.log(
				`  enable ${module}: ${done ? 'ok' : String(got.json['throwMessage'] ?? got.json['error'] ?? 'refused').slice(0, 120)}`
			);
			if (done) enabled.add(module);
			else {
				next.push(module);
				why.set(module, String(got.json['throwMessage'] ?? got.json['error'] ?? 'refused'));
			}
		}
		if (next.length === pending.length) {
			// modules whose config each needs the other's (atelier's aincient_audit and aincient_flows)
			// only install together, in one call
			if (next.length > 1 && next.every((m) => /unmet dependencies/.test(why.get(m) ?? ''))) {
				const got = await site.owned(
					`/enable?module=${encodeURIComponent(next[0] as string)}&with=${encodeURIComponent(next.slice(1).join(','))}`,
					{ method: 'POST' }
				);
				console.log(
					`  enable ${next.join(' + ')} together: ${got.json['ok'] === true ? 'ok' : String(got.json['throwMessage'] ?? got.json['error'] ?? 'refused').slice(0, 120)}`
				);
				if (got.json['ok'] === true) {
					for (const m of next) enabled.add(m);
					pending = [];
				}
			}
			break;
		}
		pending = next;
	}
	await revive();
	for (const module of pending) failures.push(`enable ${module}: ${why.get(module)}`);
	const stats = await site.owned('/serve-stats');
	const rows = /"rowsToday":\s*(\d+)/.exec(JSON.stringify(stats.json))?.[1];
	const patchSummary =
		done.patches === undefined ? undefined : patchNote(done.patches, plan.patches);
	const parts = [
		failures.length > 0 ? `${failures.length} failed: ${failures.slice(0, 4).join(' | ')}` : '',
		`${packages}/${Object.keys(plan.packages).length} registry packages`,
		done.lockRefused ? `lock install refused (${done.lockRefused}), installed per package` : '',
		done.dropped
			? `${done.dropped} lock packages not sent (skipped by the route or not needed)`
			: '',
		`${uploaded}/${plan.custom.length - (sent.held ?? 0)} custom uploaded (${sent.held ?? 0} held by the pack or install)`,
		sent.libraries ?? '',
		`${enabled.size}/${plan.modules.length} modules enabled`,
		unused.length > 0
			? `${unused.length} not enabled on the site, skipped: ${unused.map((f) => f.split(' ')[0]).join(', ')}`
			: '',
		rows
			? `${rows} rows written by the delivery (free allows ${FREE_DAILY_ROWS.toLocaleString('en-US')} a day)`
			: '',
		process.env.CORPUS_PLAN ? `run with PLAN=${process.env.CORPUS_PLAN}` : ''
	];
	const patchText =
		patchSummary?.note ??
		(plan.patches > 0 ? `${plan.patches} composer patches not applied` : '');
	const note = installNote(parts, patchText);
	const patchesDegraded = patchSummary?.degraded ?? plan.patches > 0;
	const state: RowState =
		failures.length > 0 ? 'unsupported' : patchesDegraded ? 'degraded' : 'inline';
	return { state, note, enabled: enabled.size, wanted: plan.modules.length };
}

/**
 * Enables between restarts of the local worker, which never collects the interpreters it drops. One:
 * a large module's enable leaves a 122 MiB interpreter behind, and the very next boot beside it took
 * wrangler down (mantle2, islandora, atelier, 2026-09-29).
 */
const REVIVE_EVERY = 1;

const TINY_PNG = Uint8Array.from(
	atob(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
	),
	(c) => c.charCodeAt(0)
);

const unescapeHtml = (text: string) =>
	text
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&amp;/g, '&');

/** the status or error messages Drupal printed on a page, as plain text */
export function messagesOf(body: string): string {
	const found = [...body.matchAll(/class="messages[^"]*"[\s\S]{0,900}?<\/div>/g)]
		.map((m) =>
			m[0]
				.replace(/<[^>]+>/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
		)
		// update status repeats its notice on every admin page; it says nothing about the form
		.filter((m) => !/There (is a security update|are updates) available/.test(m));
	if (found.length > 0) return found.join(' | ').slice(0, 400);
	// a failed render answers JSON with the reason, not a Drupal page
	try {
		const error = (JSON.parse(body) as { error?: unknown }).error;
		if (typeof error === 'string' && error !== '') return `error body: ${error}`.slice(0, 600);
	} catch {
		// not JSON, so there is no message to read
	}
	return 'no message on the page';
}

/** the text under a form field's error marker, which carries the reasons the page summary leaves out */
export function inlineErrors(body: string, limit: number): string {
	return [...body.matchAll(/form-item__error-message[^>]*>([\s\S]{0,20000}?)<\/div>/g)]
		.map((m) =>
			m[1]!
				.replace(/<[^>]+>/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
		)
		.join(' | ')
		.slice(0, limit);
}

/** when cron last finished; the log keeps older runs, so only this moving proves the click ran it */
export const CRON_LAST_SQL =
	"SELECT CAST(value AS TEXT) AS v FROM key_value WHERE collection = 'state' AND name = 'system.cron_last'";

/** the queue cron row from what the Run cron click changed and what it answered */
export function cronVerdict(
	before: string,
	after: string,
	status: number,
	messages: string
): { state: 'inline' | 'degraded' | 'unsupported'; note: string } {
	if (after === '' || after === before)
		return {
			state: 'unsupported',
			note: `the run answered ${status}; ${messages}; system.cron_last did not move`
		};
	// the work finished but the answer was an error page, which a person clicking Run cron would see
	if (status >= 500)
		return {
			state: 'degraded',
			note: `cron ran, but the Run cron post answered ${status}: ${messages}`
		};
	return { state: 'inline', note: 'cron ran from the administration form' };
}

/** the halt a drain ended on, which answers 200 with no `error`; null when the last beat ran clean */
export function haltedBeat(json: Record<string, unknown>): string | null {
	const beats = ((json['ran'] as { beats?: Record<string, unknown>[] } | undefined)?.beats ??
		[]) as Record<string, unknown>[];
	const last = beats[beats.length - 1];
	if (last === undefined || last['ok'] !== false) return null;
	return `the run halted: ${String(last['reason'] ?? last['kind'])}${last['detail'] ? `: ${String(last['detail']).slice(0, 240)}` : ''}`;
}

/** the beats one updb drain answer reports, in order */
function drainBeats(json: Record<string, unknown>): Record<string, unknown>[] {
	return (json['ran'] as { beats?: Record<string, unknown>[] } | undefined)?.beats ?? [];
}

/** the plan a plan beat carries, cut to the fields that say where an update was dropped */
export function planFields(result: unknown): Record<string, unknown> | undefined {
	const plan = result as Record<string, unknown> | undefined;
	if (!plan) return undefined;
	const updates = (plan['updates'] ?? []) as { fn?: unknown }[];
	return {
		startingUpdates: plan['startingUpdates'],
		updates: updates.map((u) => u.fn),
		disallowed: plan['disallowed'],
		postUpdates: plan['postUpdates'],
		postUpdateFiles: plan['postUpdateFiles'],
		codeId: plan['codeId'],
		codeFunctionCount: plan['codeFunctionCount'],
		counts: plan['counts'],
		warnings: plan['warnings']
	};
}

/**
 * Reads the same page again while the site says its render job is still being built.
 *
 * The pending page carries a two second meta refresh and a retry-after, so a browser asks again for
 * the same path; a request for another path meanwhile is refused as foreign to the one job slot.
 */
export async function followRenderJob<T extends { res: Pick<Response, 'status' | 'headers'> }>(
	read: () => Promise<T>,
	polls = 90,
	sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<T> {
	let got = await read();
	for (let i = 0; i < polls && isRenderPending(got.res); i++) {
		const wait = Number(got.res.headers.get('retry-after'));
		await sleep((Number.isFinite(wait) && wait > 0 ? wait : 2) * 1000);
		got = await read();
	}
	return got;
}

/** whether an answer is the site's pending page for a render built in steps; a navigation gets it as a 200 */
function isRenderPending(res: Pick<Response, 'status' | 'headers'>): boolean {
	return res.headers.get('x-cfw-render-job') === 'pending';
}

/** re-reads after each fill while the answer is still pending, the answer of a queued render */
export async function readSettled<T extends { res: Pick<Response, 'status' | 'headers'> }>(
	read: () => Promise<T>,
	fill: () => Promise<unknown>,
	pauseMs = 2000
): Promise<T> {
	let got = await read();
	for (let i = 0; i < 20 && (got.res.status === 503 || isRenderPending(got.res)); i++) {
		await fill();
		await new Promise((r) => setTimeout(r, pauseMs));
		got = await read();
	}
	return got;
}

/** whether an updb drain answer says another beat is owed */
function moreBeats(json: Record<string, unknown>): boolean {
	const beats = ((json['ran'] as { beats?: { more?: boolean }[] } | undefined)?.beats ?? []) as {
		more?: boolean;
	}[];
	return beats.length > 0 && beats[beats.length - 1]?.more === true;
}

/** the markup of the one form on a page whose `form_id` is given, so its hidden fields stand alone */
export function formHtml(body: string, formId: string): string | null {
	for (const form of body.match(/<form[\s\S]*?<\/form>/g) ?? [])
		if (form.includes(`name="form_id" value="${formId}"`)) return form;
	// the whole page would post whichever form comes first, which pressed Save on the performance page
	return null;
}

/** the excerpt of a page a verdict is taken from, with markup and blank runs removed */
const excerpt = (body: string, at: RegExp) => {
	const i = body.search(at);
	return body
		.slice(Math.max(0, i - 40), i + 200)
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
};

/**
 * The rows beyond a render, each taken from something the site did: a multipart upload read back
 * from the file store, cron run from the administration form, the update chain drained, the caches
 * cleared, a single configuration item imported and read back, and the update module's fetch.
 */
async function driveCapabilities(
	site: Local,
	set: (row: string, state: RowState, note?: string) => void
): Promise<void> {
	const guarded = async (row: string, run: () => Promise<void>) => {
		if (!wants(row)) return;
		setSensorStep(row);
		try {
			await run();
		} catch (e) {
			set(
				row,
				'unsupported',
				`the probe threw: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`
			);
		}
	};

	await guarded('file rw', async () => {
		const form = await site.page('/media/add/image', true);
		if (form.res.status !== 200 || !form.body.includes('files[field_media_image_0]')) {
			// no media form on this site: write through public:// and read back from a dropped interpreter
			const tag = crypto.randomUUID();
			const w = await site.owned(`/files?op=write&body=${tag}`);
			const r = await site.owned('/files?op=read&drop=1');
			const same = w.json['ok'] === true && r.json['body'] === tag;
			set(
				'file rw',
				same ? 'inline' : 'unsupported',
				same
					? 'written through public:// and read back after the interpreter was dropped; the site has no media image form'
					: `the site has no media image form (/media/add/image answered ${form.res.status}); the file store probe: write ${w.status}, read ${r.status}`
			);
			return;
		}
		const file = {
			field: 'files[field_media_image_0]',
			name: 'corpus.png',
			type: 'image/png',
			bytes: TINY_PNG
		};
		let sent = await site.upload(
			'/media/add/image',
			{
				...hiddenFields(form.body),
				...requiredText(form.body),
				'field_media_image[0][alt]': 'corpus',
				op: 'Save'
			},
			file
		);
		// fields the site flags as invalid (openculturas asks for a licence source) are filled once, the
		// way the administrator would, and the form is sent again
		const flagged = sent.res.status === 200 ? filledFlags(sent.body) : {};
		if (Object.keys(flagged).length > 0)
			sent = await site.upload(
				'/media/add/image',
				{
					...hiddenFields(sent.body),
					...requiredText(sent.body),
					'field_media_image[0][alt]': 'corpus',
					...flagged,
					op: 'Save'
				},
				file
			);
		// what the site stored, read from its own tables rather than from whichever page links it
		const stored = await site.owned(
			`/sql?q=${encodeURIComponent("SELECT f.uri AS uri FROM media__field_media_image m JOIN file_managed f ON f.fid = m.field_media_image_target_id WHERE f.filename LIKE 'corpus%' ORDER BY f.fid DESC LIMIT 1")}`
		);
		const uri = (stored.json['rows'] as { uri?: string }[] | undefined)?.[0]?.uri;
		const href = uri?.startsWith('public://')
			? `/sites/default/files/${uri.slice('public://'.length)}`
			: null;
		const back = href ? await within(`GET ${href}`, new URL(href, site.origin)) : null;
		const bytes = back ? new Uint8Array(await back.arrayBuffer()) : new Uint8Array();
		const same = back?.status === 200 && bytes.length === TINY_PNG.length;
		// a re-rendered form carries its own errors; only a redirect needs the next page fetched
		const after =
			uri || sent.res.status === 200 ? sent : await site.page('/media/add/image', true);
		set(
			'file rw',
			same ? 'inline' : 'unsupported',
			same
				? 'a multipart image upload through the media form was stored and read back byte for byte'
				: uri
					? `the media was saved at ${uri} and ${href} answered ${back?.status} with ${bytes.length} bytes`
					: `upload answered ${sent.res.status} and no media row names the file; ${messagesOf(after.body)}${errorFieldNames(after.body).length > 0 ? `; flagged fields: ${errorFieldNames(after.body).join(', ')}` : ''}`
		);
	});

	await guarded('queue cron', async () => {
		const page = await site.page('/admin/config/system/cron', true);
		const cronLast = async () => {
			const read = () => site.owned(`/sql?q=${encodeURIComponent(CRON_LAST_SQL)}`);
			// a job holding the object answers 503, which would read as cron never having run
			let got = await read();
			for (let wait = 0; wait < 6 && got.status === 503; wait++) {
				await new Promise((resolve) => setTimeout(resolve, 5000));
				got = await read();
			}
			return String((got.json['rows'] as { v?: string }[] | undefined)?.[0]?.v ?? '');
		};
		const before = await cronLast();
		const ran = await site.post('/admin/config/system/cron', {
			...hiddenFields(page.body),
			op: 'Run cron'
		});
		const after = await site.page('/admin/config/system/cron', true);
		const redirected = ran.res.status >= 300 && ran.res.status < 400;
		const verdict = cronVerdict(
			before,
			await cronLast(),
			ran.res.status,
			messagesOf(redirected ? after.body : ran.body)
		);
		set('queue cron', verdict.state, verdict.note);
	});

	await guarded('update', async () => {
		// a wrangler restart leaves no resident interpreter, so a halted first run is retried once warm
		let bad: { status: number; json: Record<string, unknown> } | undefined;
		let prepared = { status: 0, json: {} as Record<string, unknown> };
		let drained = prepared;
		// every drain answer carries one beat, so the note reads all of them, not the last call's
		let beats: Record<string, unknown>[] = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			await site.page('/admin/modules', true);
			prepared = await site.owned('/updb?action=prepare', { method: 'POST' });
			beats = [];
			// a reset or busy object answers 503 with retry-after; the next drain resumes the run
			const drain = async () => {
				let reply = await site.owned('/updb?action=drain', { method: 'POST' });
				for (let wait = 0; wait < 10 && reply.status === 503; wait++) {
					await new Promise((resolve) => setTimeout(resolve, 5000));
					reply = await site.owned('/updb?action=drain', { method: 'POST' });
				}
				return reply;
			};
			drained = await drain();
			beats.push(...drainBeats(drained.json));
			for (let i = 0; i < 120 && drained.status === 200 && moreBeats(drained.json); i++) {
				drained = await drain();
				beats.push(...drainBeats(drained.json));
			}
			bad = [prepared, drained].find(
				(r) =>
					r.status !== 200 || r.json['error'] !== undefined || haltedBeat(r.json) !== null
			);
			if (!bad) break;
			// abandon needs a written reason, and leaves the site fenced; a run halted by a dev server
			// restart (unit-unverifiable) is retried once on a clean slate
			await site.owned(
				`/updb?action=abandon&reason=${encodeURIComponent('corpus lane retry after a halted run')}`,
				{ method: 'POST' }
			);
			await site.owned('/ops?op=state-set&arg=system.maintenance_mode&arg=0');
		}
		console.log(
			`[lane-updb] ${JSON.stringify({
				prepared: prepared.json['ran'] ?? prepared.json,
				beats: beats.map((b) => ({
					beat: b['beat'],
					kind: b['kind'],
					fn: b['fn'],
					ran: b['ran'],
					more: b['more'],
					phase: b['phase'],
					reason: b['reason'],
					plan: b['kind'] === 'plan' ? planFields(b['result']) : undefined
				}))
			})}`
		);
		set(
			'update',
			bad ? 'unsupported' : 'inline',
			bad
				? (haltedBeat(bad.json) ?? JSON.stringify(bad.json).slice(0, 300))
				: updateNote(prepared.json, { ran: { beats } })
		);
	});

	await snapshotStats(site, 'update');

	await guarded('cache rebuild', async () => {
		const page = await site.page('/admin/config/development/performance', true);
		// the page carries two forms; the button belongs to the clear-cache one, and posting the
		// other's form_id runs Save configuration instead
		const form = formHtml(page.body, 'system_clear_cache');
		if (form === null) {
			set(
				'cache rebuild',
				'unknown',
				'the performance page carried no system_clear_cache form'
			);
			return;
		}
		const posted = await site.post('/admin/config/development/performance', {
			...hiddenFields(form),
			op: 'Clear all caches'
		});
		const shown = await readSettled(
			() => site.page('/admin/config/development/performance', true),
			() => site.owned('/fill')
		);
		let home = await readSettled(
			() => site.page('/'),
			() => site.owned('/fill')
		);
		// a front page set to another path (govcms and thunder use /user/login) answers a redirect
		const moved = home.res.headers.get('location');
		if ([301, 302, 303, 307].includes(home.res.status) && moved !== null) {
			const target = new URL(moved, site.origin);
			if (target.origin === site.origin)
				home = await site.page(target.pathname + target.search);
		}
		// a front page for signed-in users (farmOS) refuses anonymous visitors by design
		if (home.res.status === 403 || home.res.status === 404)
			home = await site.page('/user/login');
		const cleared = /Caches cleared/.test(shown.body);
		const ok = cleared && home.res.status === 200 && !ERROR_PAGE.test(home.body);
		set(
			'cache rebuild',
			ok ? 'inline' : 'unsupported',
			[
				ok
					? undefined
					: cleared
						? `/ answered ${home.res.status} after the clear`
						: `the clear answered ${posted.res.status} without the Caches cleared message; ${messagesOf(shown.body)}`,
				flushHeaderNote(
					posted.res.headers,
					posted.res.status >= 500 && posted.body.includes('The site restarted')
				)
			]
				.filter(Boolean)
				.join('; ')
		);
	});

	await snapshotStats(site, 'cache rebuild');

	await guarded('config import', async () => {
		const exportPath =
			'/admin/config/development/configuration/single/export/system.simple/system.site';
		let exported = await site.page(exportPath, true);
		// the config UI is core's config module, which a site that deploys config another way leaves off
		if (exported.res.status === 404) {
			await site.owned('/enable?module=config', { method: 'POST' });
			exported = await site.page(exportPath, true);
		}
		addProbe({
			export: { status: exported.res.status, first300: exported.body.slice(0, 300) }
		});
		const yaml = /<textarea[^>]*name="export"[^>]*>([\s\S]*?)<\/textarea>/.exec(
			exported.body
		)?.[1];
		if (exported.res.status !== 200 || yaml === undefined) {
			set(
				'config import',
				'unsupported',
				`the single export answered ${exported.res.status} without the item`
			);
			return;
		}
		const changed = unescapeHtml(yaml).replace(
			/^slogan:.*$/m,
			"slogan: 'config-import-corpus'"
		);
		const form = await site.page('/admin/config/development/configuration/single/import', true);
		addProbe({
			importForm: {
				route: '/admin/config/development/configuration/single/import',
				status: form.res.status,
				...formSummary(form.body)
			}
		});
		const askFields = {
			// scoped: a page carrying a second form (varbase) posted that form's build id instead
			...hiddenFields(formHtml(form.body, 'config_single_import_form') ?? form.body),
			config_type: 'system.simple',
			config_name: 'system.site',
			import: changed,
			op: 'Import'
		};
		const asked = await site.post(
			'/admin/config/development/configuration/single/import',
			askFields
		);
		addProbe({
			importPost: {
				fields: Object.keys(askFields),
				status: asked.res.status,
				first300: asked.body.slice(0, 300)
			}
		});
		const confirmed = await site.post('/admin/config/development/configuration/single/import', {
			...hiddenFields(formHtml(asked.body, 'config_single_import_form') ?? asked.body),
			op: 'Confirm'
		});
		addProbe({
			importConfirm: { status: confirmed.res.status, first300: confirmed.body.slice(0, 300) }
		});
		await site.batch(confirmed.res.headers.get('location'));
		// the last batch hop can take the dev server down, and the read then lands on a restart
		let info = await site.page('/admin/config/system/site-information', true);
		for (let i = 0; i < 6 && info.res.status !== 200; i++) {
			await new Promise((r) => setTimeout(r, 5000));
			info = await site.page('/admin/config/system/site-information', true);
		}
		const ok = info.res.status === 200 && info.body.includes('config-import-corpus');
		// a failed read says nothing unless the page it judged is in the record
		if (!ok) {
			addProbe({
				importRead: {
					status: info.res.status,
					slogan: /<input[^>]*name="site_slogan"[^>]*>/.exec(info.body)?.[0] ?? null,
					messages: messagesOf(info.body),
					lane: info.res.headers.get('x-cfw-lane'),
					render: info.res.headers.get('x-cfw-page')
				}
			});
		}
		if (!ok && sensorDir !== null) {
			// whether the textarea comes back filled says which side lost the field; a short value tells
			// a length limit from a field-level loss
			const echo = (body: string) =>
				body.match(/<textarea[^>]*name="import"[^>]*>[\s\S]{0,120}/)?.[0] ?? null;
			const short = await site.post('/admin/config/development/configuration/single/import', {
				...askFields,
				import: 'a: 1'
			});
			addProbe({
				importEcho: {
					longReasons: inlineErrors(asked.body, 1500),
					shortReasons: inlineErrors(short.body, 1500),
					long: echo(asked.body),
					short: echo(short.body),
					shortStatus: short.res.status,
					shortMessages: messagesOf(short.body)
				}
			});
		}
		set(
			'config import',
			ok ? 'inline' : 'unsupported',
			ok
				? 'system.site was imported from YAML and read back'
				: `import answered ${asked.res.status}, confirm ${confirmed.res.status}, read ${info.res.status}; ${messagesOf(asked.body)} | ${messagesOf(confirmed.body)}; reasons: ${inlineErrors(asked.body, 600)}; posted ${changed.length} characters into a form with fields ${[...form.body.matchAll(/<(?:input|textarea|select)[^>]*name="([^"]+)"/g)].map((m) => m[1]).join(', ')}`
		);
	});

	await guarded('outbound http', async () => {
		const check = async () => {
			await site.page('/admin/reports/updates/check', true);
			const report = await site.page('/admin/reports/updates', true);
			const failed = /Failed to get available update data|unable to fetch/i.test(report.body);
			return { report, ok: /Last checked/i.test(report.body) && !failed };
		};
		const sensing = sensorDir !== null;
		if (sensing)
			addProbe({
				reachableFromLane: await reachable(UPDATE_REGISTRY),
				httpBefore: await httpStats(site)
			});
		// the status page offers Check manually only while no update data is stored, and the report
		// page below stores some, so the link is read first
		// stored data from an earlier check (a kept site holds it) hides the link, so it is cleared the way
		// update_storage_clear() does
		const cleared = await site.owned(
			`/sql?q=${encodeURIComponent("DELETE FROM key_value_expire WHERE collection IN ('update','update_available_release','update_available_releases')")}`
		);
		if (sensing) addProbe({ updateDataCleared: cleared.json['rowsWritten'] ?? cleared.status });
		const status = (await site.page('/admin/reports/status', true)).body;
		const link = /href="([^"]*\/admin\/reports\/updates\/check\?[^"]*)"/.exec(status)?.[1];
		if (sensing)
			addProbe({
				statusLink: link !== undefined,
				statusUpdateRow: excerpt(status, /Drupal core update status/i)
			});
		if (link) {
			// the link carries the route's token and drains five projects per Batch step, so each request
			// makes a handful of fetches; the report page drains every project in one render
			const start = await site.page(unescapeHtml(link), true);
			await site.batch(start.res.headers.get('location'));
			const report = await site.page('/admin/reports/updates', true);
			const batchOk =
				/Last checked/i.test(report.body) &&
				!/Failed to get available update data|unable to fetch/i.test(report.body);
			if (sensing)
				addProbe({
					batchCheckOk: batchOk,
					batchStart: start.res.status,
					httpAfterBatch: await httpStats(site)
				});
			if (batchOk) {
				set(
					'outbound http',
					'parked',
					'the update check run from its Check manually link in Batch steps fetched from the registry through the parked fetch'
				);
				return;
			}
		}
		let got = await check();
		if (sensing) addProbe({ checkOk: got.ok, httpAfterCheck: await httpStats(site) });
		if (got.ok) {
			set(
				'outbound http',
				'parked',
				'the update check fetched from the registry through the parked fetch'
			);
			return;
		}
		// a refused park falls back to the deferred queue, which the next drain answers
		for (let i = 0; i < 6; i++) {
			const drained = await site.owned('/httpdrain');
			if (Number(drained.json['remaining'] ?? 0) === 0) break;
		}
		got = await check();
		set(
			'outbound http',
			got.ok ? 'degraded' : 'unsupported',
			got.ok
				? 'the update check needed its fetch drained from the deferred queue before data arrived'
				: excerpt(got.report.body, /Failed to get|Last checked|updates/i)
		);
	});
}

// #endregion

// #region migrating an installed distribution

const nativeDir = () => join(import.meta.dir, 'native');
const NATIVE_IMAGE = 'corpus-native';

/** the administrator password native/install.sh sets, which a landed database keeps */
export const NATIVE_ADMIN_PASS = 'corpus';

/**
 * The claim body for a database landed on a deployed worker. It keeps the native administrator,
 * so the claim saves no user: that save loads every field config in the database, and a module
 * whose code the pre-claim install never got in (it answered 503 during a rebuild) throws there.
 */
export function landedClaimBody(siteName: string): Record<string, unknown> {
	return { migrated: true, siteName };
}

/** the shared box is being timed while this directory exists; heavy steps wait it out */
export function waitForTimingLock(lock = '/tmp/paisley-timing.lock'): void {
	while (existsSync(lock)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
}

/**
 * Installs a repository natively in Docker, the state a customer's server is in.
 *
 * The result is `<out>/site.sqlite` beside the composer tree it was installed from. A failed install
 * is returned with its output tail, because that failure is the repository's row, not the lane's.
 */
export function nativeInstall(
	repo: RepoEntry,
	cloneDir: string,
	out: string,
	from: ProjectPlan = projectPlan(cloneDir)
): { ok: true; out: string } | { ok: false; why: string } {
	// a tree and database built by buildsmith's scripts/fixture.ts stand in for the docker install
	const built = process.env.FIXTURE_OUT ? join(process.env.FIXTURE_OUT, repo.id) : '';
	if (built !== '' && existsSync(join(built, 'site.sqlite'))) {
		cpSync(built, out, { recursive: true });
		return { ok: true, out };
	}
	if (existsSync(join(out, 'site.sqlite'))) return { ok: true, out };
	waitForTimingLock();
	const plan = nativePlan(cloneDir, from);
	// a failed attempt leaves a tree `create-project` refuses to write into; kept for its log
	if (existsSync(join(out, 'site')))
		renameSync(join(out, 'site'), join(out, `site.failed-${Date.now()}`));
	mkdirSync(out, { recursive: true });
	spawnSync('docker', ['build', '-q', '-t', NATIVE_IMAGE, nativeDir()], { encoding: 'utf8' });
	const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
	const ran = spawnSync(
		'docker',
		[
			'run',
			'--rm',
			'--user',
			uid,
			'--memory',
			'4g',
			'--cpus',
			'4',
			'--cpu-shares',
			'128',
			'-e',
			`KIND=${plan.kind}`,
			'-e',
			`PROFILE=${plan.profile}`,
			'-e',
			`PROFILE_PKG=${plan.pkg ?? ''}`,
			'-e',
			`TEMPLATE=${plan.template ?? ''}`,
			'-e',
			`CORE=${repo.core}`,
			'-e',
			`RECIPES=${(repo.recipes ?? []).join(' ')}`,
			'-e',
			`RECIPE_REQUIRES=${Object.entries(repo.recipe_requires ?? {})
				.flatMap(([recipe, deps]) => deps.map((dep) => `${recipe}:${dep}`))
				.join(' ')}`,
			'-e',
			`INSTALL_ARGS=${(repo.install_args ?? []).join(' ')}`,
			'-e',
			`OMIT=${(repo.omit ?? []).join(' ')}`,
			'-v',
			`${out}:/out`,
			'-v',
			`${cloneDir}:/clone:ro`,
			'-v',
			`${join(nativeDir(), 'install.sh')}:/install.sh:ro`,
			NATIVE_IMAGE,
			'bash',
			'/install.sh'
		],
		{ encoding: 'utf8', timeout: 60 * 60_000, maxBuffer: 64 * 1024 * 1024 }
	);
	if (ran.status === 0 && existsSync(join(out, 'site.sqlite'))) return { ok: true, out };
	const log = join(out, 'install.log');
	const lines = (existsSync(log) ? readFileSync(log, 'utf8') : `${ran.stdout}\n${ran.stderr}`)
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l && !/^-\s+Installing|^\d+ package/.test(l));
	const tail = nativeCause(lines);
	return {
		ok: false,
		why: `native install of ${plan.kind} ${plan.profile}${plan.template ? ` from ${plan.template}` : ''} failed: ${tail}`.slice(
			0,
			700
		)
	};
}

/** installed schema a lane seeds per repository, so its newer hook_update_N run as pending units */
const SEEDED_SCHEMA: Record<string, { module: string; schema: number }> = {
	// thunder_update_8327 is the last removed update, so 8327 is the oldest schema that still applies
	thunder: { module: 'thunder', schema: 8327 }
};

/** lowers one module's installed schema in a native database; a missing row is an error, not a no-op */
export function seedSchema(db: string, module: string, schema: number): void {
	const conn = new DatabaseSync(db);
	try {
		const done = conn
			.prepare(
				"UPDATE key_value SET value = ? WHERE collection = 'system.schema' AND name = ?"
			)
			.run(`i:${schema};`, module);
		if (Number(done.changes) !== 1) throw new Error(`no system.schema row for ${module}`);
	} finally {
		conn.close();
	}
}

/** what a migrated site needs delivered: its locked contrib, the profile, and any custom code */
export function migratedPlan(
	cloneDir: string,
	out: string,
	repo: RepoEntry,
	anachron: boolean
): ProjectPlan {
	const site = join(out, 'site');
	const own = projectPlan(cloneDir);
	const native = projectPlan(site);
	const profile = nativePlan(cloneDir, own).profile;
	const at = moduleDir(cloneDir, profile);
	return {
		profile,
		packages: lockedContrib(site, profile, Object.keys(repo.requires ?? {})),
		custom: [
			...(at === null ? [] : [{ name: profile, dir: at, kind: 'module' as const }]),
			...native.custom.filter((c) => c.name !== profile)
		],
		modules: [],
		patches: Math.max(own.patches, native.patches),
		libraries: anachron ? libraryDirsFrom([cloneDir, site]) : [],
		// the native site's patches.lock.json names every patch composer applied, with its sha256
		...(native.lockInstall ? { lockInstall: native.lockInstall } : {})
	};
}

/** files the migrated database replaces in the worker tree, restored when the run ends */
const SWAPPED = ['assets/drupal/site.sqlite', 'assets/.assetsignore'];

/** copies the swapped files aside and returns where each went; the restore removes the copies */
export function setAside(root: string): (file: string) => string {
	const aside = join(root, '.corpus-swap');
	const kept = (f: string) => join(aside, f.replace(/\W/g, '_'));
	mkdirSync(aside, { recursive: true });
	// a copy still aside means a killed run never restored, and the tree holds its database; setting
	// that aside instead handed every later fixture on the tree another site's pack
	for (const f of SWAPPED) if (existsSync(kept(f))) copyFileSync(kept(f), join(root, f));
	for (const f of SWAPPED) copyFileSync(join(root, f), kept(f));
	return kept;
}

/**
 * Lands the installed database through `drangler migrate install --db` and returns the restore.
 *
 * The worker tree is the lane's workspace, so the files the install rewrites are copied aside first
 * and put back, with the chunks rebuilt, once the repository has been driven.
 */
export function landDatabase(root: string, db: string, drangler: string): () => void {
	const aside = join(root, '.corpus-swap');
	const kept = setAside(root);
	const restoreChunks = swapPaths(root, ['assets/drupal-sql']);
	// the front-end libraries the native build fetched from the project's own package repositories,
	// which no registry serves; `--code` carries them inside the database the way production does
	const libraries = nativeLibraries(dirname(db));
	const code = libraries === null ? null : join(aside, 'code');
	if (code !== null) {
		mkdirSync(code, { recursive: true });
		linkLibraries(join(code, 'libraries'), libraries!);
	}
	const run = (args: string[]) => {
		const r = spawnSync('bun', args, { cwd: root, encoding: 'utf8', timeout: 30 * 60_000 });
		if (r.status !== 0)
			throw new Error(`${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout).slice(-300)}`);
	};
	try {
		run([
			drangler,
			'migrate',
			'install',
			'--db',
			db,
			...(code === null ? [] : ['--code', code]),
			'--repack',
			'--resume',
			'--checkpoint',
			join(aside, 'checkpoint.json'),
			'--workspace',
			root
		]);
	} catch (e) {
		restore();
		throw e;
	}
	function restore() {
		for (const f of SWAPPED) {
			copyFileSync(kept(f), join(root, f));
			rmSync(kept(f));
		}
		restoreChunks();
	}
	return restore;
}

/** the native build's `libraries/`, under whichever docroot the project uses, or null */
export function linkLibraries(link: string, target: string): void {
	// a link left by an earlier run dangles once its native build is gone, and existsSync reads it as absent
	rmSync(link, { force: true });
	symlinkSync(target, link);
}

export function nativeLibraries(out: string): string | null {
	for (const docroot of ['web', 'docroot', 'html', 'public']) {
		const dir = join(out, 'site', docroot, 'libraries');
		if (existsSync(dir)) return resolve(dir);
	}
	return null;
}

/**
 * Copies the shipping paths aside and returns the restore that puts them back in place.
 *
 * A copy still aside means a killed run never restored, so it goes back before the next copy is taken.
 * A path that was absent before the swap is absent again after the restore.
 */
export function swapPaths(root: string, paths: readonly string[]): () => void {
	const aside = join(root, '.corpus-swap', 'stock');
	const kept = (f: string) => join(aside, f.replace(/\W/g, '_'));
	const restoreOne = (f: string) => {
		rmSync(join(root, f), { recursive: true, force: true });
		if (existsSync(kept(f))) cpSync(kept(f), join(root, f), { recursive: true });
		rmSync(kept(f), { recursive: true, force: true });
	};
	mkdirSync(aside, { recursive: true });
	for (const f of paths) if (existsSync(kept(f))) restoreOne(f);
	for (const f of paths)
		if (existsSync(join(root, f))) cpSync(join(root, f), kept(f), { recursive: true });
	return () => {
		for (const f of paths) restoreOne(f);
	};
}

/** runs one build step with its output echoed as it arrives, and throws on a non-zero exit */
function runStep(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): void {
	const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
	if (r.status !== 0)
		throw new Error(`${[cmd, ...args].slice(0, 2).join(' ')} exited ${r.status}`);
}

/** the install flags a stock fixture names */
const STOCK_FLAGS = ['profile', 'extra-modules', 'recipes'];
/** the shipping Drupal modules, of which the install always enables `update` */
const STOCK_SHIPPING = ['update', 'media', 'drupflare'];

/**
 * bakeRuntime's options for a stock fixture's install flags. The shipping set is `update`, `media` and
 * `drupflare`; a flag list that drops `media` skips it, and `--recipes` follows the profile as bakeRuntime
 * applies it (the shipping recipe for `standard` only).
 */
export function stockOptions(
	flags: readonly string[]
): Pick<BakeRuntimeOptions, 'profile' | 'modules' | 'skipModules'> {
	const named = (name: string) =>
		flags.find((f) => f.startsWith(`--${name}=`))?.slice(name.length + 3);
	for (const flag of flags)
		if (!STOCK_FLAGS.some((name) => flag.startsWith(`--${name}=`)))
			throw new Error(`no stock install flag ${flag}`);
	const profile = named('profile') ?? 'standard';
	const extra = (named('extra-modules') ?? 'media,drupflare').split(',').filter((m) => m !== '');
	const recipes = named('recipes');
	const shipped = profile === 'standard' ? 'page_content_type' : '';
	if (recipes !== undefined && recipes !== shipped)
		throw new Error(`--recipes=${recipes} is not what bakeRuntime applies to ${profile}`);
	return {
		profile,
		modules: extra.filter((m) => !STOCK_SHIPPING.includes(m)),
		skipModules: STOCK_SHIPPING.filter((m) => m !== 'update' && !extra.includes(m))
	};
}

/** what a stock bake writes under the worker; the lane puts each back after the run */
const STOCK_BAKED = [
	'assets/driver.json',
	'assets/anachron.json',
	'assets/core',
	'assets/modules',
	'assets/themes',
	'assets/agg',
	'assets/drupal-pf',
	'assets/drupal-sql',
	'assets/drupal/site.sqlite',
	'assets/drupal/twig-bake.json',
	'src/ops/driver-digest.ts',
	'src/ops/container-digest.ts',
	'src/ops/generated/core-pack.ts',
	'src/ops/generated/shipped-anachron.ts'
];

/**
 * Bakes a stock database from its install flags with bakeRuntime: the database, its container row and its
 * chunks in the shipping prefix. The run then drives the pack as shipped with this database in it. The
 * returned restore puts the shipped files back, and a failed bake restores before it throws.
 */
export async function provisionStockDatabase(
	root: string,
	repo: RepoEntry,
	work: string
): Promise<() => void> {
	const restore = swapPaths(root, STOCK_BAKED);
	try {
		await bakeRuntime(root, {
			cms: 'drupal',
			src: join(root, 'drupal-src'),
			cache: join(work, 'drupal-bake'),
			log: (line) => console.log(line),
			...stockOptions(repo.site_db ?? [])
		});
	} catch (e) {
		restore();
		throw e;
	}
	return restore;
}

/** the one theme a bare WordPress tree keeps: the default theme, and the only one the pack publishes */
const WP_BARE_THEME = 'twentytwentyfive';

/** removes every plugin and every theme but `theme` from a WordPress tree; each directory's index.php stays */
export function pruneWordpressTree(tree: string, theme: string): void {
	const prune = (dir: string, keep: readonly string[]) => {
		for (const name of readdirSync(join(tree, dir)))
			if (name !== 'index.php' && !keep.includes(name))
				rmSync(join(tree, dir, name), { recursive: true, force: true });
	};
	prune('wp-content/plugins', []);
	prune('wp-content/themes', [theme]);
}

/** writes a project checkout's composer install, prepared through buildsmith, to `out`. */
async function layWordpressProject(
	root: string,
	repo: CmsRepo,
	work: string,
	out: string
): Promise<void> {
	const cache = join(work, 'wordpress-checkout');
	const log = (line: string) => console.log(line);
	const host = createNodeHost({ root: join(cache, 'store') });
	const drivers = await resolveDrivers(root, host, cache, {}, log);
	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });
	const [packed] = await bakeDriver(
		{
			drupflare: await input(drivers.drupflare),
			rom: await input(drivers.rom),
			streamHttp: await input(drivers.streamHttp)
		},
		{ cms: 'wordpress' }
	);
	const checkout = await checkoutSource(`${repo.repo}#${repo.sha}`, { cache, host, log });
	const prepared = await prepareWordPressProject({
		tree: await readTree(checkout.dir, host),
		driver: JSON.parse(new TextDecoder().decode(packed!.bytes)),
		host,
		target: { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.5' } },
		policy: {
			lock: 'prefer',
			objective: 'latency',
			compression: { mode: 'none' },
			trustScope: 'corpus-wordpress-project',
			budget: defaultBudget('latency')
		},
		meter: new BudgetMeter(defaultBudget('latency'))
	});
	rmSync(out, { recursive: true, force: true });
	await writeTree(prepared, out, host);
}

/**
 * Bakes the site for a WordPress stock fixture, as `assets:wordpress` does, from the tree the entry names. A
 * bare tree is a copy pruned to one theme with no plugins, so the locked tree stays whole for the default entry.
 * A project tree is the checkout's composer install through buildsmith, baked the same way. The returned restore
 * puts the shipped pack and layout back, and a failed build restores before it throws.
 */
export async function provisionWordpress(
	root: string,
	repo: CmsRepo,
	work: string
): Promise<() => void> {
	let tree = join(root, 'wordpress-src');
	if (repo.tree === 'bare') {
		tree = join(work, 'wordpress-bare', repo.id);
		rmSync(tree, { recursive: true, force: true });
		cpSync(join(root, 'wordpress-src'), tree, { recursive: true });
		pruneWordpressTree(tree, WP_BARE_THEME);
	} else if (repo.tree === 'project') {
		tree = join(work, 'wordpress-project', repo.id);
		await layWordpressProject(root, repo, work, tree);
	}
	const restore = swapPaths(root, [
		'assets/wordpress',
		'assets/wordpress-site',
		'src/ops/generated/core-pack.ts',
		'src/wordpress/generated/layout.ts'
	]);
	try {
		rmSync(join(root, 'assets/wordpress'), { recursive: true, force: true });
		rmSync(join(root, 'assets/wordpress-site'), { recursive: true, force: true });
		await bakeRuntime(root, {
			cms: 'wordpress',
			src: tree,
			cache: join(work, 'wordpress-bake', repo.id),
			log: (line) => console.log(line)
		});
	} catch (e) {
		restore();
		throw e;
	}
	return restore;
}

/** the Joomla version a `Version.php` declares, from its MAJOR, MINOR and PATCH constants */
export function sourceVersion(versionPhp: string): string | undefined {
	const part = (name: string) => new RegExp(`${name} = (\\d+);`).exec(versionPhp)?.[1];
	const [major, minor, patch] = ['MAJOR_VERSION', 'MINOR_VERSION', 'PATCH_VERSION'].map(part);
	return major === undefined || minor === undefined || patch === undefined
		? undefined
		: `${major}.${minor}.${patch}`;
}

/**
 * The rows of a Joomla run whose site runs another version than the fixture asks for: every row unknown with
 * the reason. A site whose install never passed had no version to compare, so its rows keep their own verdicts.
 */
export function versionRows(
	rows: Record<string, { state: RowState; note?: string }>,
	running: string | undefined,
	asked: string
): Record<string, { state: RowState; note?: string }> {
	if (running === asked) return rows;
	const install = rows['install'];
	if (running === undefined && (install === undefined || !PASSING.has(install.state)))
		return rows;
	const why =
		running === undefined
			? `the Joomla version the site runs could not be read, so ${asked} is not confirmed`
			: `the site runs Joomla ${running}, not the ${asked} this fixture asks for`;
	return Object.fromEntries(
		Object.keys(rows).map((row) => [row, { state: 'unknown' as const, note: why }])
	);
}

/**
 * A legacy Joomla fixture's source, read from its own pin and never from the shipped lock.
 *
 * A `package` fixture unpacks its Full Package after the digest check. A `git` fixture clones its commit and
 * runs composer for the vendor directory, which the git tag does not carry.
 */
async function joomlaTree(repo: CmsRepo, dir: string): Promise<string> {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	if (repo.tree === 'package') {
		const url = repo.package_url;
		const sha256 = repo.package_sha256;
		if (url === undefined || sha256 === undefined)
			throw new Error(`${repo.id}: a package fixture needs package_url and package_sha256`);
		const res = await within(`GET package for ${repo.id}`, url, {}, 600_000);
		if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		const digest = digestOf('sha256', bytes);
		if (digest !== `sha256:${sha256}`)
			throw new Error(`${url} is ${digest}, not sha256:${sha256}`);
		const archive = join(dir, 'package.tar.gz');
		writeFileSync(archive, bytes);
		const untar = spawnSync('tar', ['-xzf', archive, '-C', dir], { encoding: 'utf8' });
		if (untar.status !== 0) throw new Error(`tar of ${url}: ${untar.stderr.slice(0, 300)}`);
		rmSync(archive, { force: true });
	} else {
		clone(repo, dir);
		runStep(
			'composer',
			[
				'install',
				'--no-dev',
				'--no-scripts',
				'--no-interaction',
				'--no-progress',
				// only vendors code; joomla 5 locks symfony/ldap, which the build host may lack
				'--ignore-platform-req=ext-ldap',
				'--working-dir',
				dir
			],
			dir
		);
	}
	return dir;
}

/**
 * Packs and bakes a legacy Joomla fixture's own version the way `assets:joomla` does for the shipped one, and
 * returns the restore that puts the shipped pack and database back. A source that reports another version
 * fails before any shipped file is moved.
 */
export async function provisionJoomla(
	root: string,
	repo: CmsRepo,
	work: string
): Promise<() => void> {
	const tree = await joomlaTree(repo, join(work, 'joomla-tree', repo.id));
	const found = sourceVersion(readFileSync(join(tree, 'libraries/src/Version.php'), 'utf8'));
	if (found !== repo.core)
		throw new Error(
			`the source at ${repo.sha.slice(0, 8)} reports Joomla ${found ?? 'none'}, not ${repo.core}`
		);
	const restore = swapPaths(root, [
		'assets/joomla',
		'assets/joomla-site',
		'src/joomla/driver-digest.ts'
	]);
	try {
		rmSync(join(root, 'assets/joomla'), { recursive: true, force: true });
		const cache = join(work, 'joomla-bake', repo.id);
		await bakeRuntime(root, {
			cms: 'joomla',
			src: tree,
			cache,
			log: (line) => console.log(line),
			...(repo.packages === undefined
				? {}
				: { extensions: packageSources(repo.packages, cache) })
		});
	} catch (e) {
		restore();
		throw e;
	}
	return restore;
}

// #endregion

/**
 * The two prepare calls a first visitor's claim makes. `force=1` keeps the front worker from making
 * them again, so the answers come back here; the claim itself is sent after.
 */
// a claim answers once and reports nothing before it, so its bound is total time
const CLAIM_MS = 900_000;

async function prepareDirect(origin: string): Promise<PrepareAnswer[]> {
	const answers: PrepareAnswer[] = [];
	for (const phase of ['warm', 'consistency'] as const) {
		const start = Date.now();
		const res = await within(
			`POST /firstrun phase=${phase}`,
			new URL(`/firstrun?force=1&phase=${phase}`, origin),
			{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
			CLAIM_MS
		);
		const text = await res.text();
		const ms = Date.now() - start;
		let body: unknown = text;
		try {
			body = JSON.parse(text);
		} catch {
			// the answer stays as text; prepareOutcome reads it as refused
		}
		answers.push({ phase, status: res.status, body, ms });
		console.error(phaseLine(`claim-${phase}`, ms));
	}
	return answers;
}

/** the rebuild job the site holds, or null when none is open */
async function rebuildJobOf(site: Local): Promise<unknown> {
	const reply = (await site.owned('/rebuild-state')).json as { rebuild?: { job?: unknown } };
	return reply.rebuild?.job ?? null;
}

/** the enabled-set fingerprint, read from `core.extension` the way the object reads it */
async function enabledFingerprint(site: Local): Promise<string> {
	const q =
		"SELECT CAST(data AS TEXT) AS d FROM config WHERE name = 'core.extension' AND collection = ''";
	const ext = await site.owned(`/sql?q=${encodeURIComponent(q)}`);
	const text = String((ext.json['rows'] as { d?: string }[] | undefined)?.[0]?.d ?? '');
	return extensionFingerprint(text);
}

/** the `cache_container` rows in place, by cid and byte size */
async function bakedRowsOf(site: Local): Promise<BakedRow[]> {
	const q = 'SELECT cid, length(data) AS bytes FROM cache_container';
	const got = await site.owned(`/sql?q=${encodeURIComponent(q)}`);
	const rows = (got.json['rows'] as { cid: string; bytes: number }[] | undefined) ?? [];
	return rows.map((r) => ({ cid: r.cid, bytes: Number(r.bytes) }));
}

/** the baked `container.json` variants of the shipped pack, by module-set fingerprint */
function packedVariants(root: string): PackedContainer {
	return JSON.parse(readFileSync(join(root, 'assets', 'drupal-sql', 'container.json'), 'utf8'));
}

async function driveRepo(
	repo: RepoEntry,
	corpus: Corpus,
	workRoot: string,
	port: number,
	migrated?: { out: string; base?: RepoEntry },
	anachron?: string,
	d7Tree?: string
): Promise<RepoResult['rows']> {
	const fixtureRows = rowsFor(corpus.rows, repo);
	const rows = unknownRows(fixtureRows);
	// rows run one after another, so the gap since the last one is what this one took
	let rowAt = Date.now();
	const set = (row: string, state: RowState, note?: string) => {
		if (!fixtureRows.includes(row) || !wants(row)) return;
		console.log(`[lane-row] ${row} ${state} +${((Date.now() - rowAt) / 1000).toFixed(1)}s`);
		rowAt = Date.now();
		const known = repo.notes?.[row];
		const cause =
			state === 'unsupported' && /answered 5\d\d/.test(note ?? '')
				? lastError(dev.logFile)
				: undefined;
		const text = [note, cause, state === 'inline' ? undefined : known]
			.filter(Boolean)
			.join('; ');
		rows[row] = text ? { state, note: text } : { state };
	};
	const dir = d7Tree ?? join(workRoot, repo.id);
	// the stock pack is deployed as shipped: no clone, no upload, and its admin password is minted
	const stock = repo.install === 'pack';
	if (d7Tree === undefined && !stock) clone(repo, dir);
	const remote = deployedOrigin(process.argv, process.env);
	const boot = (stateDir?: string) =>
		startDevServer({
			label: `corpus-${repo.id}`,
			port,
			vars: {
				PW_DIAGNOSTICS: '1',
				...projectEnv(repo.env),
				...parseCorpusVars(process.env.CORPUS_VARS)
			},
			...(process.env.CORPUS_CONFIG ? { config: process.env.CORPUS_CONFIG } : {}),
			keep: true,
			...(stateDir ? { stateDir } : {})
		});
	const drangler =
		process.env.DRANGLER ??
		join(import.meta.dir, '..', '..', '..', '..', 'drangler', 'src', 'cli.ts');
	const workerRoot = join(import.meta.dir, '..', '..', '..');
	// a deployed worker already carries its database (corpus/deploy.ts landed it before the deploy)
	const restoreDb =
		migrated && !remote
			? landDatabase(workerRoot, join(migrated.out, 'site.sqlite'), drangler)
			: stock && repo.site_db !== undefined && !remote
				? await provisionStockDatabase(workerRoot, repo, workRoot)
				: () => undefined;
	let dev: DevServer = remote ? remoteServer(remote) : await boot(resumeStateDir);
	if (sensorsOn()) beginSensors(join(workRoot, '..', 'logs', repo.id), () => dev.logFile);
	const revive = async () => {
		// a deployed object has no process to restart; the pause lets one the platform reset come back
		if (remote) return void (await new Promise((r) => setTimeout(r, 2000)));
		const { stateDir } = dev;
		await dev.stop();
		for (let attempt = 0; ; attempt++) {
			await new Promise((r) => setTimeout(r, 3000));
			try {
				dev = await boot(stateDir);
				return;
			} catch (e) {
				if (attempt >= 2) throw e;
			}
		}
	};
	try {
		const statsDir = join(workRoot, '..', 'logs', repo.id);
		const modules = repo.modules ?? [];
		let site: Local;
		let pass = '';
		let owner = '';
		let delivered: Awaited<ReturnType<typeof deliverProject>> | null = null;
		let modular: Awaited<ReturnType<typeof deliverModules>> | null = null;
		let loginNeeded = true;
		let stockJobs = 0;
		let rowsFrom = 0;
		if (resumeStateDir === undefined) {
			if (anachron !== undefined) {
				const sent = await deliverAnachron(dev.origin, 'pw-diagnostics', anachron);
				console.log(
					`  anachron ${sent.ok ? `delivered rev ${sent.rev ?? '?'}` : 'failed'}`
				);
				if (!sent.ok)
					return unsettled(fixtureRows, `anachron delivery failed: ${sent.error}`);
			}
			let migrationDone = false;
			let lastMigrate = '';
			// each call is one slice of replay; five identical answers in a row is no progress
			let unchanged = 0;
			for (let i = 0; i < 100 && !migrationDone && unchanged < 5; i++) {
				const m = await within('GET /migrate?all=1', new URL('/migrate?all=1', dev.origin));
				const text = await m.text();
				const answer = `${m.status} ${text.slice(0, 300)}`;
				unchanged = answer === lastMigrate ? unchanged + 1 : 0;
				lastMigrate = answer;
				migrationDone = (() => {
					try {
						return (JSON.parse(text) as { done?: boolean }).done === true;
					} catch {
						return false;
					}
				})();
			}
			// a database that is still replaying has no router yet, and the claim then fails far from the cause
			if (!migrationDone && remote)
				return unsettled(
					fixtureRows,
					`the database replay did not finish (${unchanged >= 5 ? 'five calls answered the same' : '100 calls'}); the last answer was ${lastMigrate}`
				);
			// a migrated database names modules whose code is not delivered yet, and the claim boots a
			// kernel over it (varbase: Class "ctools_views_config_..." does not exist), so the registry
			// packages go in first; `/install` is reachable before the claim here because the lane runs
			// with PW_DIAGNOSTICS
			const clone = migrated?.base ? join(workRoot, migrated.base.id) : dir;
			const migratedPlanned = migrated
				? await withDeclaredPatches(
						migratedPlan(
							clone,
							migrated.out,
							migrated.base ?? repo,
							anachron !== undefined
						),
						join(migrated.out, 'site'),
						[clone, join(migrated.out, 'site')]
					)
				: null;
			const preinstalled = migratedPlanned
				? await installPackages(
						Object.assign(new Local(dev.origin, ''), { onLost: revive }),
						migratedPlanned
					)
				: undefined;
			// the profile and custom code go in before the claim too: the claim boots Drupal, and a
			// database naming profiles/herbie fails to parse a profile that is not there yet
			const preuploaded =
				migratedPlanned && preinstalled
					? await uploadCustom(
							new Local(dev.origin, ''),
							migratedPlanned,
							drangler,
							revive,
							heldPackages(migratedPlanned, preinstalled)
						)
					: undefined;
			if (preuploaded) await revive();
			if (preinstalled) await revive();
			const keepsAdmin = migrated !== undefined && remote !== undefined;
			pass = keepsAdmin ? NATIVE_ADMIN_PASS : `corpus-${crypto.randomUUID()}`;
			// a large migrated database is still replaying after the polls above, and the claim answers
			// 503 until it is done; an empty token was then passed on silently and every upload refused
			const phases = stock ? await prepareDirect(dev.origin) : [];
			const enabledBefore = stock ? await enabledFingerprint(new Local(dev.origin, '')) : '';
			let claimMs = 0;
			let claimStatus = 0;
			let claimText = '';
			let tally: ClaimTally = { holds: 0, lost: 0, restarts: 0 };
			setSensorStep('claim');
			for (;;) {
				const claimStart = Date.now();
				let answer: ClaimAnswer;
				try {
					const claim = await sensed(
						dev.origin,
						'',
						'/firstrun',
						{ method: 'POST' },
						() =>
							within(
								'POST /firstrun',
								new URL('/firstrun', dev.origin),
								{
									method: 'POST',
									headers: { 'content-type': 'application/json' },
									body: JSON.stringify(
										keepsAdmin
											? landedClaimBody(`corpus ${repo.id}`)
											: {
													adminName: 'admin',
													// a stock claim leaves the password to the object, which the lane reads from the answer
													adminPass: stock ? undefined : pass,
													siteName: `corpus ${repo.id}`
												}
									)
								},
								CLAIM_MS
							)
					);
					claimStatus = claim.status;
					claimText = await claim.text();
					claimMs = Date.now() - claimStart;
					answer = { status: claimStatus, text: claimText };
					console.log(`  claim answered ${claimStatus} in ${Date.now() - claimStart} ms`);
				} catch (error) {
					answer = { error };
					console.log(
						`  claim failed in ${Date.now() - claimStart} ms: ${String(error)}`
					);
				}
				const step = claimStep(tally, answer);
				tally = step.tally;
				if (step.action === 'rethrow') throw answer.error;
				if (step.action === 'exhausted') throw new Error(step.note);
				if (step.action === 'answered') break;
				if (step.action === 'restart') {
					await revive();
					continue;
				}
				await new Promise((r) => setTimeout(r, step.action === 'hold' ? 2000 : 1000));
			}
			owner = await claimOwner(dev.origin, claimStatus, claimText, pass);
			if (owner === '' && !stock)
				writeFileSync(join(tmpdir(), `cfw-claim-${repo.id}.json`), claimText);
			if (owner === '')
				throw new Error(
					`/firstrun answered ${claimStatus} with no owner token: ${stock ? 'body withheld, it carries a password' : claimText.slice(0, 3000)}`
				);
			site = new Local(dev.origin, owner);
			site.onLost = revive;
			if (stock) {
				pass = (JSON.parse(claimText) as { adminPass?: string }).adminPass ?? pass;
				const packed = packedVariants(workerRoot);
				const cell = bakedClaimCell({
					phases,
					claimStatus,
					claimMs,
					holds: tally.holds,
					enabled: enabledBefore,
					variants: packed.variants.map((v) => v.modules)
				});
				set('baked claim', cell.state, cell.note);
				console.error(phaseLine('claim', claimMs));
				stockJobs = (await rebuildJobOf(site)) === null ? 0 : 1;
				rowsFrom = Date.now();
			}

			setSensorStep('install');
			delivered = migratedPlanned
				? await deliverProject(
						site,
						migratedPlanned,
						drangler,
						revive,
						preinstalled,
						preuploaded,
						migrated ? enabledExtensions(join(migrated.out, 'site.sqlite')) : undefined
					)
				: repo.install === 'project'
					? await deliverProject(
							site,
							projectPlan(join(dir, repo.root ?? '.')),
							drangler,
							revive
						)
					: null;
			modular =
				repo.install === 'modify' && (!delivered || migrated?.base !== undefined)
					? await deliverModules(
							site,
							dir,
							modules,
							drangler,
							revive,
							repo.requires,
							repo.stability,
							repo.force,
							anachron
						)
					: null;
			// a Drupal 7 profile keeps its front-end libraries beside it, and the converted tree carries none
			const d7Libraries =
				modular && d7Tree !== undefined
					? await uploadLibraries(
							site,
							libraryDirsFrom([d7Tree, join(nativeRoot(), repo.id, 'site')]),
							drangler
						)
					: undefined;
			if (modular && d7Libraries) modular.failures.push(...d7Libraries.failures);
			const libraryText = d7Libraries?.note ? `; ${d7Libraries.note}` : '';
			if (modular && modules.length > 0 && modular.enabled.length === 0) {
				const why = modular.failures.join('; ');
				for (const row of fixtureRows)
					set(
						row,
						'unsupported',
						row === 'install' ? why : `blocked by install: ${why.slice(0, 300)}`
					);
				return rows;
			}
			if (delivered && migrated) {
				set(
					'install',
					delivered.state,
					`${delivered.note}; migrated: native install, database landed through migrate install, profile and custom code uploaded`
				);
			} else if (delivered) {
				set('install', delivered.state, delivered.note);
				// a project that enables nothing still boots a container; the renders below score it
				if (delivered.wanted > 0)
					set(
						'container build',
						delivered.enabled > 0 ? 'inline' : 'unsupported',
						delivered.enabled > 0
							? 'the container was rebuilt by the enables'
							: 'no module enabled'
					);
			} else if (modular) {
				const { failures, enabled } = modular;
				if (failures.length === 0)
					set('install', 'inline', libraryText ? libraryText.slice(2) : undefined);
				else if (enabled.length === modules.length)
					set(
						'install',
						'inline',
						`all ${modules.length} modules enabled; the registry reported ${failures.join('; ')}${libraryText}`
					);
				else
					set(
						'install',
						'unsupported',
						`${failures.join('; ')}; ${enabled.length} of ${modules.length} modules enabled${libraryText}`
					);
				set('container build', 'inline', 'the container was rebuilt by the enable');
			} else if (stock) {
				set(
					'install',
					'inline',
					'claimed by /firstrun with an admin password the object minted; the password is not recorded'
				);
			} else {
				set('install', 'inline');
			}

			await captureStats(site, statsDir, 'install');
			// the container rebuild the install owes holds every render 503 until it commits, and the
			// rows would read those holds as their own failures
			const slot = await awaitInstallSettled(site);
			if (slot.waitedMs > 0)
				console.error(`[lane] waited ${slot.waitedMs} ms for the step slot`);
			if (slot.open !== undefined) {
				const why = `install continuation still open after ${slot.waitedMs} ms: ${slot.open}`;
				for (const row of fixtureRows) if (row !== 'install') set(row, 'unsupported', why);
				return rows;
			}
		} else {
			const session = remote
				? deployedResumeSession(resumeStateDir, remote, repo.id, process.env)
				: readLaneSession(resumeStateDir, repo.id);
			owner = session.owner;
			pass = session.pass;
			site = new Local(dev.origin, owner);
			site.onLost = revive;
			site.cookie = session.cookie;
			loginNeeded = session.cookie === '';
			const probe = await site.owned('/serve-stats');
			if (probe.status !== 200)
				throw new Error(
					`the resumed site rejected its owner token (answered ${probe.status}); ${sessionCommand(repo.id, remote)}`
				);
		}
		const enabledModules = modular?.enabled ?? modules;
		const moduleShaped =
			modular !== null || (resumeStateDir !== undefined && modules.length > 0);
		let anon = await site.page('/');
		// a site whose front page is for signed-in users (farmOS) refuses anonymous visitors on
		// purpose; its login page is the anonymous render then
		// and one set to content the install does not carry (openculturas' /node/100) is a 404 natively
		const front = anon.res.status;
		const refused = front === 403 || front === 404;
		if (refused) anon = await site.page('/user/login');
		const anonOk = anon.res.status === 200 && !ERROR_PAGE.test(anon.body);
		set(
			'anon render',
			anonOk ? 'inline' : 'unsupported',
			anonOk
				? refused
					? `/ answered ${front} (${front === 403 ? 'a front page for signed-in users' : 'a front page set to content this install does not carry'}), so /user/login was rendered anonymously`
					: undefined
				: `${refused ? '/user/login' : '/'} answered ${anon.res.status}`
		);
		if (migrated)
			set(
				'container build',
				anonOk ? 'inline' : 'unsupported',
				'the container was built on the first boot over the migrated database'
			);
		else if (delivered && delivered.wanted === 0)
			set(
				'container build',
				anonOk ? 'inline' : 'unsupported',
				'the project enables no module, so the container is the one the first boot built'
			);
		else if ((delivered && delivered.wanted > 0) || modular) {
			const cell = rowAfterEnables(
				anonOk,
				anon.res.status,
				'the container was rebuilt by the enables and the site then rendered',
				'the enables ran and the first render'
			);
			set('container build', cell.state, cell.note);
		} else if (stock) {
			const enabled = await enabledFingerprint(site);
			const packed = packedVariants(workerRoot);
			const expected = (packed.variants.find((v) => v.modules === enabled)?.rows ?? []).map(
				(r) => ({ cid: r.cid, bytes: base64Bytes(r.data).length })
			);
			stockJobs += (await rebuildJobOf(site)) === null ? 0 : 1;
			const cell = bakedContainerCell({
				enabled,
				expected,
				rows: await bakedRowsOf(site),
				jobsOpened: stockJobs,
				frontStatus: front
			});
			set('container build', cell.state, cell.note);
		}

		let noSession: string | undefined;
		if (loginNeeded) {
			const form = await site.page('/user/login');
			const login = await site.post('/user/login', {
				// scoped to the login form: a page that also carries another form's build id breaks the post
				...hiddenFields(formHtml(form.body, 'user_login_form') ?? form.body),
				name: 'admin',
				pass,
				op: 'Log in'
			});
			site.cookie = sessionFrom(login.res.headers.getSetCookie()) ?? '';
			if (process.argv.includes('--keep'))
				console.log(
					`  lane session written to ${writeLaneSession(
						remote ? join(workRoot, 'sessions', repo.id) : dev.stateDir,
						{ owner, pass, cookie: site.cookie, ...(remote ? { origin: remote } : {}) }
					)}`
				);
			// rigs still pass the older CODEX_ACCESS_FILE name
			const accessFile = process.env.ACCESS_FILE ?? process.env.CODEX_ACCESS_FILE;
			if (accessFile)
				writeFileSync(accessFile, accessFileBody(owner, pass, site.cookie), {
					mode: 0o600
				});
			// every authenticated row fails after a login that set no session, so say why once
			noSession =
				site.cookie === ''
					? `the login answered ${login.res.status} with no session cookie; ${messagesOf(login.body)}`
					: undefined;
		}
		const gate = await acceptInterstitial(site);
		const admin = await site.reach('/admin/modules', true);
		const listed = enabledModules.every((m) =>
			admin.body.includes(`edit-modules-${m.replace(/_/g, '-')}-enable`)
		);
		const reached = admin.res.status === 200 && listed;
		// a redirect that keeps the probe from its page is not an incompatibility until its cause is known
		const stopped = !reached && admin.via.length > 0;
		const walled = gate.via.length > 0 ? (gate.via[gate.via.length - 1] as string) : null;
		set(
			'auth render',
			reached ? 'inline' : stopped ? 'unknown' : 'unsupported',
			reached
				? gate.accepted
					? `the administrator accepted ${gate.accepted}, which the site puts in front of every admin page, before the probes`
					: undefined
				: stopped
					? `/admin/modules was redirected to ${admin.via.join(' then ')} and the probe never reached it (${admin.res.status})`
					: [`/admin/modules answered ${admin.res.status}`, noSession]
							.filter(Boolean)
							.join('; ')
		);

		if (modular) await revive();
		if (wants('entity crud')) {
			const listing = await site.page('/node/add', true);
			const type =
				contentTypeFrom(listing.body) ??
				/\/node\/add\/([a-z0-9_]+)/.exec(listing.res.headers.get('location') ?? '')?.[1] ??
				'page';
			const add = await site.page(`/node/add/${type}`, true);
			const nodeForm = formHtml(add.body, `node_${type}_form`) ?? add.body;
			const created = await site.post(`/node/add/${type}`, {
				...formValues(nodeForm),
				...hiddenFields(add.body),
				...requiredText(add.body),
				'title[0][value]': 'corpus',
				'body[0][value]': 'corpus',
				op: 'Save'
			});
			// a save redirects wherever the site sends it (Open Y's activity goes to its listing), so a
			// redirect that names no node is followed up by finding the node the form just created
			const nid =
				/\/node\/(\d+)/.exec(created.res.headers.get('location') ?? '')?.[1] ??
				([302, 303].includes(created.res.status)
					? await newestNode(site, type, 'corpus')
					: undefined);
			if (nid) {
				const del = await site.page(`/node/${nid}/delete`, true);
				const gone = await site.post(`/node/${nid}/delete`, {
					...hiddenFields(del.body),
					op: 'Delete'
				});
				set(
					'entity crud',
					[302, 303].includes(gone.res.status) ? 'inline' : 'unsupported',
					gone.res.status === 303 || gone.res.status === 302
						? undefined
						: `delete answered ${gone.res.status}`
				);
			} else if (contentTypeFrom(listing.body) === null && created.res.status === 404) {
				// a site with no content type at all (open intranet) is scored on a taxonomy term
				const term = await termCrud(site);
				set('entity crud', term.ok ? 'inline' : 'unsupported', term.note);
			} else {
				set(
					'entity crud',
					'unsupported',
					`node create (${type}) answered ${created.res.status}${created.res.status === 200 ? `: ${messagesOf(created.body)}` : ''}`
				);
			}
		}
		if (wants('form submit')) {
			const settings = await site.page('/admin/config/system/site-information', true);
			const saved = await site.post('/admin/config/system/site-information', {
				...textFields(settings.body),
				...hiddenFields(settings.body),
				site_slogan: 'corpus',
				op: 'Save configuration'
			});
			const submitted =
				[200, 302, 303].includes(saved.res.status) && !ERROR_PAGE.test(saved.body);
			set(
				'form submit',
				submitted ? 'inline' : 'unsupported',
				submitted
					? undefined
					: [`the site information save answered ${saved.res.status}`, noSession]
							.filter(Boolean)
							.join('; ')
			);
		}

		setSensorStep('capabilities');
		if (modular) await revive();
		await driveCapabilities(site, set);
		await captureStats(site, statsDir, 'capabilities');
		setSensorStep('module-workflow');

		if (wants('module workflow')) {
			const own = repo.checks ?? [];
			const derived =
				own.length === 0 && moduleShaped ? derivedChecks(dir, enabledModules) : [];
			const checks =
				own.length > 0
					? own
					: derived.length > 0
						? derived
						: ['/admin/reports/status', '/admin/config'];
			if (moduleShaped && own.length === 0 && derived.length === 0) {
				const cell = rowAfterEnables(
					anonOk,
					anon.res.status,
					`${enabledModules.join(', ')} enabled and listed; the modules declare no static routes`,
					`${enabledModules.join(', ')} enabled, but the site`
				);
				set('module workflow', cell.state, cell.note);
			} else {
				const failed: string[] = [];
				const blocked: string[] = [];
				for (const path of checks) {
					const got = await site.reach(path, true);
					const appAnswer =
						derived.length > 0 &&
						got.res.status === 404 &&
						/json/.test(got.res.headers.get('content-type') ?? '');
					const accepted =
						derived.length > 0
							? [200, 302, 303, 403].includes(got.res.status)
							: got.res.status === 200;
					if ((!accepted && !appAnswer) || ERROR_PAGE.test(got.body)) {
						const line = `${path} answered ${got.res.status}${ERROR_PAGE.test(got.body) ? `: ${excerpt(got.body, ERROR_PAGE)}` : ''}`;
						failed.push(
							got.via.length > 0
								? `${line} after redirects to ${got.via.join(' then ')}`
								: line
						);
					} else if (walled !== null && got.via[got.via.length - 1] === walled) {
						blocked.push(`${path} was redirected to ${got.via.join(' then ')}`);
					}
				}
				set(
					'module workflow',
					failed.length > 0 ? 'unsupported' : blocked.length > 0 ? 'unknown' : 'inline',
					failed.length > 0
						? failed.join('; ')
						: blocked.length > 0
							? `${blocked.join('; ')}; the probe never reached the page`
							: `${derived.length > 0 ? 'routes from its routing file: ' : ''}${checks.join(', ')}`
				);
			}
		}

		await captureStats(site, statsDir, 'module-workflow');
		// what the finished site enables, so the fixtures page can say which modules a verified
		// codebase ran; read from the live object rather than inferred from the repository
		const ext = await site.owned(
			`/sql?q=${encodeURIComponent("SELECT CAST(data AS TEXT) AS d FROM config WHERE name = 'core.extension' AND collection = ''")}`
		);
		const text = String((ext.json['rows'] as { d?: string }[] | undefined)?.[0]?.d ?? '');
		enabledBy.set(repo.id, [...extensionNames(text)].sort());
		deliveredBy.set(repo.id, await readDelivered(site));

		if (walled !== null)
			for (const row of fixtureRows) {
				const cell = rows[row];
				if (
					cell?.state === 'unsupported' &&
					/answered 30\d|Redirecting to/.test(cell.note ?? '')
				)
					rows[row] = {
						state: 'unknown',
						note: `${cell.note}; the probe was redirected to ${walled} and never reached its page`
					};
			}
		// the run's own meter, which a certification record reads the same way before teardown
		setSensorStep('end');
		const meters = (await site.owned('/serve-stats')).json;
		console.log(`[lane-meters] ${JSON.stringify({ repo: repo.id, ...pickSensors(meters) })}`);
		const libs = await site.owned(`/sql?q=${encodeURIComponent(LIBRARY_PATHS_SQL)}`);
		console.log(`[lane-libs] ${JSON.stringify(libs.json['rows'] ?? libs.json)}`);
		if (process.env.CORPUS_STATS_OUT)
			writeFileSync(
				`${process.env.CORPUS_STATS_OUT}.digest.json`,
				JSON.stringify(await readSiteDigest(site))
			);
		await captureStats(site, statsDir, 'end');
		if (stock) console.error(phaseLine('rows', Date.now() - rowsFrom));
		return rows;
	} catch (e) {
		// the dev server's log is deleted with it, and it is the only account of a crash
		const tail = existsSync(dev.logFile) ? readFileSync(dev.logFile, 'utf8').slice(-600) : '';
		throw new Error(
			`${e instanceof Error ? e.message : String(e)}${tail ? `; wrangler: ${tail.replace(/\s+/g, ' ')}` : ''}`
		);
	} finally {
		// after stop(), which resolves once the log sink has flushed
		await dev.stop();
		finishSensors(dev.stateDir);
		if ((process.env.CORPUS_TRACE || sensorsOn()) && existsSync(dev.logFile)) {
			const logs = join(workRoot, '..', 'logs');
			mkdirSync(logs, { recursive: true });
			copyFileSync(dev.logFile, join(logs, `wrangler-${repo.id}.log`));
		}
		restoreDb();
		if (!remote && resumeStateDir === undefined && !process.argv.includes('--keep'))
			rmSync(dev.stateDir, { recursive: true, force: true });
	}
}

// #endregion

/** the CMS tables a Drupal run renders beside its own, from the two corpus files that list them */
function cmsSections(root: string): CmsSection[] {
	return [
		{ label: 'WordPress', corpus: loadCorpus('wordpress', root) },
		{ label: 'Joomla', corpus: loadCorpus('joomla', root) }
	];
}

/** a WordPress or Joomla run: local only, one or more `--repo` fixtures, each driven by its CMS row driver */
async function runCms(
	cms: Exclude<CmsName, 'drupal'>,
	args: readonly string[],
	root: string
): Promise<void> {
	if (args.includes('--deployed')) {
		const refusal = deployedRefusal(cms);
		if (refusal !== undefined) throw new Error(refusal);
	}
	const lane = lanePlan(args, process.env);
	if (lane.rows !== undefined)
		throw new Error(`--rows is not supported with --cms=${cms}; the run drives every row`);
	if (lane.repos === undefined) throw new Error(`--cms=${cms} needs --repo=<id>`);
	const corpus = loadCorpus(cms, root);
	for (const repo of corpus.repos) repo.sha = process.env[shaEnv(repo.id)] ?? repo.sha;
	checkNotVerifiable(corpus);
	const unknown = lane.repos.filter((id) => !corpus.repos.some((r) => r.id === id));
	if (unknown.length > 0) throw new Error(`no ${cms} fixture ${unknown.join(', ')}`);
	const driver = driverFor(cms);
	const drupal = loadCorpus('drupal', root);
	const { json: jsonPath, matrix: matrixPath } = resultPaths(root, false);
	const file: Compatibility = existsSync(jsonPath)
		? (JSON.parse(readFileSync(jsonPath, 'utf8')) as Compatibility)
		: { rows: drupal.rows, repos: {} };
	const run = stampRun(
		process.env.GITHUB_RUN_ID
			? `github:${process.env.GITHUB_RUN_ID}`
			: `local:${new Date().toISOString()}`,
		undefined
	);
	const ran: Record<string, RepoResult> = {};
	let port = Number(process.env.CORPUS_PORT ?? 8840);
	for (const repo of corpus.repos) {
		if (!lane.repos.includes(repo.id)) continue;
		const date = new Date().toISOString().slice(0, 10);
		const started = Date.now();
		let restorePack = (): void => undefined;
		try {
			if (cms === 'joomla') {
				if (repo.tree !== undefined)
					restorePack = await provisionJoomla(
						root,
						repo,
						process.env.CORPUS_DIR ?? join(root, '.corpus')
					);
			} else if (repo.tree !== undefined)
				restorePack = await provisionWordpress(
					root,
					repo,
					process.env.CORPUS_DIR ?? join(root, '.corpus')
				);
		} catch (e) {
			ran[repo.id] = {
				sha: repo.sha,
				lane: 'fixture',
				run,
				date,
				cms,
				rows: unknownRows(
					rowsFor(corpus.rows, repo),
					`the pack did not build: ${noteOf(e)}`
				)
			};
			console.log(`${repo.id}: ${JSON.stringify(ran[repo.id]?.rows)}`);
			continue;
		}
		const dev = await startDevServer({
			label: `corpus-${cms}-${repo.id}`,
			port,
			// the CMS's own baked database; without it the object replays the Drupal chunks
			vars: {
				CMS: cms,
				PW_DIAGNOSTICS: '1',
				SQL_CHUNK_PREFIX: `${cms}/sql`,
				// a site that canonicalises its URL redirects every page to a bare localhost otherwise
				SITE_ORIGIN: `http://localhost:${port}`,
				...parseCorpusVars(process.env.CORPUS_VARS)
			}
		});
		try {
			const ctx: RowContext = {
				origin: dev.origin,
				owner: '',
				admin: { name: 'admin', pass: `corpus-${crypto.randomUUID()}` },
				http: new Local(dev.origin, ''),
				step: (line) => console.log(`${repo.id}: ${line}`),
				elapsed: () => Date.now() - started,
				fixture: repo,
				plan: 'local'
			};
			const driven = await driveRows(driver, ctx, corpus.rows, repo.not_verifiable ?? {});
			const rows = cms === 'joomla' ? versionRows(driven, ctx.running, repo.core) : driven;
			ran[repo.id] = { sha: repo.sha, lane: 'fixture', run, date, cms, rows };
		} catch (e) {
			ran[repo.id] = {
				sha: repo.sha,
				lane: 'fixture',
				run,
				date,
				cms,
				rows: unknownRows(rowsFor(corpus.rows, repo), `the lane failed: ${noteOf(e)}`)
			};
		} finally {
			// the scratch directory goes with the server, and the server's log is what explains a row
			try {
				const kept = join(
					process.env.CORPUS_LOG_DIR ?? tmpdir(),
					`corpus-${cms}-${repo.id}.dev.log`
				);
				copyFileSync(dev.logFile, kept);
				console.error(`[lane] dev server log kept at ${kept}`);
			} catch {
				// a missing log is not worth failing a finished run
			}
			await dev.stop();
			restorePack();
		}
		console.log(`${repo.id}: ${JSON.stringify(ran[repo.id]?.rows)}`);
		port++;
	}
	// read again here: a parallel run of another CMS may have written its entry while this one ran
	const latest = existsSync(jsonPath)
		? (JSON.parse(readFileSync(jsonPath, 'utf8')) as Compatibility)
		: file;
	const merged = withExemptions(mergeResults(latest, latest.rows, ran), corpus.repos);
	writeFileSync(jsonPath, `${JSON.stringify(merged, null, '\t')}\n`);
	if (matrixPath !== undefined)
		writeFileSync(matrixPath, renderMatrix(merged, drupal, cmsSections(root)));
}

async function main(): Promise<void> {
	const root = join(import.meta.dir, '..', '..', '..');
	const args = process.argv.slice(2);
	const cms = parseCms(lanePlan(args, process.env).cms);
	if (cms !== 'drupal') return runCms(cms, args, root);
	const only = args
		.find((a) => a.startsWith('--repo='))
		?.slice(7)
		.split(',');
	if (args.includes('--deployed') && !args.includes('--render-only')) {
		deployedOrigin(args, process.env);
		if (only?.length !== 1)
			throw new Error('--deployed drives one worker, so it needs exactly one --repo=<id>');
	}
	const corpus = parse(readFileSync(join(root, 'config', 'corpus.yml'), 'utf8')) as Corpus;
	for (const repo of corpus.repos) repo.sha = process.env[shaEnv(repo.id)] ?? repo.sha;
	checkNotVerifiable(corpus);
	const anachron = anachronDir(args, process.env, root);
	forceInstalls = anachron !== undefined;
	const lane = lanePlan(args, process.env);
	if (lane.rowsFor !== undefined) {
		const radius = blastRadius(changedPaths(lane.rowsFor, root), corpus.rows);
		if (radius.size === 0) console.log('no corpus row is affected by these paths');
		for (const [row, hit] of radius) console.log(`${row}: ${hit.join(', ')}`);
		if (radius.size > 0)
			console.log(
				`--rows='${withPrerequisites([...radius.keys()], corpus.rows).rows.join(',')}'`
			);
		return;
	}
	const rowsRequested = parseRows(lane.rows, corpus.rows);
	const partial = rowsRequested !== undefined && rowsRequested.length < corpus.rows.length;
	resumeStateDir = lane.resume;
	if (resumeStateDir !== undefined) {
		if (lane.repos?.length !== 1)
			throw new Error('--resume restores one site, so it needs exactly one --repo=<id>');
		if (rowsRequested === undefined)
			throw new Error('--resume needs --rows; a full run installs the site again');
	}
	const overrides =
		anachron === undefined
			? {}
			: ((parse(readFileSync(join(root, 'config', 'corpus-anachron.yml'), 'utf8')) ??
					{}) as Record<string, AnachronOverride>);
	const { json: jsonPath, matrix: matrixPath } = resultPaths(root, anachron !== undefined);
	const current = (): Compatibility =>
		existsSync(jsonPath)
			? (JSON.parse(readFileSync(jsonPath, 'utf8')) as Compatibility)
			: { rows: corpus.rows, repos: {} };

	const partialRows: Record<string, readonly string[]> = {};
	if (partial)
		for (const entry of corpus.repos) {
			if (only && !only.includes(entry.id)) continue;
			const refusal = args.includes('--deployed')
				? deployedPartialRefusal(
						current().repos[entry.id],
						entry.id,
						entry.sha,
						lane.plan,
						jsonPath
					)
				: current().repos[entry.id] === undefined
					? `no earlier record of ${entry.id} in ${jsonPath}; run the full lane once first`
					: undefined;
			if (refusal !== undefined) throw new Error(refusal);
		}
	if (resumeStateDir !== undefined && args.includes('--deployed'))
		deployedResumeSession(
			resumeStateDir,
			deployedOrigin(args, process.env) ?? '',
			lane.repos?.[0] ?? '',
			process.env
		);
	const ran: Record<string, RepoResult> = {};
	if (!args.includes('--render-only')) {
		const work = process.env.CORPUS_DIR ?? join(root, '.corpus');
		const run = stampRun(
			process.env.GITHUB_RUN_ID
				? `github:${process.env.GITHUB_RUN_ID}`
				: `local:${new Date().toISOString()}`,
			anachron === undefined ? undefined : (gitShortSha(anachron) ?? 'unversioned')
		);
		let port = Number(process.env.CORPUS_PORT ?? 8840);
		for (const entry of corpus.repos) {
			if (only && !only.includes(entry.id)) continue;
			const repo = withAnachronOverride(entry, overrides);
			const base = {
				sha: repo.sha,
				lane: 'fixture',
				run,
				date: new Date().toISOString().slice(0, 10)
			};
			waitForTimingLock();
			if (rowsRequested !== undefined) {
				const picked = planRows(
					rowsRequested,
					rowsFor(corpus.rows, repo),
					resumeStateDir !== undefined
				);
				rowSelection = new Set(picked.rows);
				partialRows[repo.id] = picked.rows;
				if (picked.added.length > 0)
					console.log(
						`${repo.id}: also driving ${picked.added.join(', ')}, which the rows need`
					);
				if (picked.held.length > 0)
					console.log(`${repo.id}: keeping ${picked.held.join(', ')} from the kept site`);
			}
			const upgrade = refusalFor(repo, { anachron: anachron !== undefined });
			if (upgrade !== null) {
				ran[repo.id] = { ...base, rows: unsettled(rowsFor(corpus.rows, repo), upgrade) };
				continue;
			}
			if (repo.install === 'none') {
				ran[repo.id] = {
					...base,
					rows: unknownRows(
						rowsFor(corpus.rows, repo),
						`not loadable: ${repo.assessment}`
					)
				};
				continue;
			}
			if (
				resumeStateDir !== undefined &&
				(repo.base !== undefined || repo.install === D7_INSTALL)
			)
				throw new Error(
					`${repo.id} installs through a distribution, which --resume cannot restore`
				);
			let migrated: { out: string; base?: RepoEntry } | undefined;
			let nativeNote: string | undefined;
			let drive = repo;
			let d7Tree: string | undefined;
			if (repo.install === D7_INSTALL && anachron !== undefined) {
				const prepared = prepareD7(repo, work, nativeRoot(), anachron, clone);
				if (!prepared.ok) {
					ran[repo.id] = {
						...base,
						rows: unsettled(rowsFor(corpus.rows, repo), prepared.why)
					};
					console.log(`${repo.id}: ${prepared.why}`);
					continue;
				}
				if (args.includes('--native-only')) continue;
				drive = prepared.target.entry;
				d7Tree = prepared.target.tree;
				nativeNote = prepared.target.note;
			}
			if (repo.install === 'profile' || repo.install === 'project') {
				const dir = join(work, repo.id);
				clone(repo, dir);
				const plan = await withRegistryProfile(projectPlan(join(dir, repo.root ?? '.')));
				// a resumed run drives the kept site, which already holds the landed database
				if (
					installPath(repo.install, plan) === 'migration' &&
					resumeStateDir === undefined
				) {
					const native = nativeInstall(
						repo,
						join(dir, repo.root ?? '.'),
						join(nativeRoot(), repo.id),
						plan
					);
					if (!native.ok) {
						ran[repo.id] = {
							...base,
							rows: unsettled(rowsFor(corpus.rows, repo), native.why)
						};
						console.log(`${repo.id}: ${native.why}`);
						continue;
					}
					if (args.includes('--native-only')) continue;
					nativeNote = nativeNoteText(
						nativeNotes(native.out, join(dir, repo.root ?? '.'))
					);
					const seed = SEEDED_SCHEMA[repo.id];
					if (seed) seedSchema(join(native.out, 'site.sqlite'), seed.module, seed.schema);
					migrated = native;
				}
			}
			// a sub-project runs inside the distribution it belongs to (open y's activity finder), so
			// the base is installed natively and migrated, and the sub-project's modules go on top
			const baseRepo = repo.base ? corpus.repos.find((r) => r.id === repo.base) : undefined;
			if (baseRepo) {
				const baseDir = join(work, baseRepo.id);
				clone(baseRepo, baseDir);
				const native = nativeInstall(
					baseRepo,
					join(baseDir, baseRepo.root ?? '.'),
					join(nativeRoot(), baseRepo.id)
				);
				if (!native.ok) {
					const why = `its base ${baseRepo.id} did not install: ${native.why}`;
					ran[repo.id] = { ...base, rows: unsettled(rowsFor(corpus.rows, repo), why) };
					console.log(`${repo.id}: ${why}`);
					continue;
				}
				nativeNote = nativeNoteText(
					nativeNotes(native.out, join(baseDir, baseRepo.root ?? '.'))
				);
				migrated = { ...native, base: baseRepo };
			}
			if (args.includes('--native-only')) continue;
			try {
				// a lost dev server ends the whole repository, so it gets one more run on a fresh state
				serverErrors.length = 0;
				repeatedAnswers.length = 0;
				enableSteps.length = 0;
				statsSnapshots.length = 0;
				let driven: RepoResult['rows'];
				try {
					driven = await driveRepo(drive, corpus, work, port, migrated, anachron, d7Tree);
				} catch (e) {
					if (!lostServer(e)) throw e;
					driven = await driveRepo(drive, corpus, work, port, migrated, anachron, d7Tree);
				}
				port++;
				if (process.env.CORPUS_STATS_OUT)
					writeFileSync(process.env.CORPUS_STATS_OUT, JSON.stringify(statsSnapshots));
				if (process.env.CORPUS_STATS_OUT)
					writeFileSync(
						`${process.env.CORPUS_STATS_OUT}.errors.json`,
						JSON.stringify(serverErrors)
					);
				if (process.env.CORPUS_STATS_OUT)
					writeFileSync(
						`${process.env.CORPUS_STATS_OUT}.repeats.json`,
						JSON.stringify(repeatedAnswers)
					);
				if (process.env.CORPUS_STATS_OUT)
					writeFileSync(
						`${process.env.CORPUS_STATS_OUT}.enables.json`,
						JSON.stringify(enableSteps)
					);
				if (process.env.CORPUS_STATS_OUT) {
					writeFileSync(
						sidecarPath(process.env.CORPUS_STATS_OUT, 'chunks'),
						JSON.stringify(chunkTrace)
					);
					writeFileSync(
						sidecarPath(process.env.CORPUS_STATS_OUT, 'phases'),
						JSON.stringify({ ...phaseMarks, uploads: uploadMarks })
					);
				}
				ran[repo.id] = {
					...base,
					rows: withServerErrorNote(
						withInstallNote(settleRows(driven), nativeNote),
						serverErrors
					),
					...(enabledBy.has(repo.id) ? { enabled: enabledBy.get(repo.id) } : {}),
					...(deliveredBy.get(repo.id) ?? {})
				};
			} catch (e) {
				ran[repo.id] = {
					...base,
					rows: unknownRows(
						rowsFor(corpus.rows, repo),
						`the lane failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`
					)
				};
			}
			console.log(`${repo.id}: ${JSON.stringify(ran[repo.id]?.rows)}`);
		}
	}
	const deployedRuns: Record<string, DeployedRun> = {};
	if (args.includes('--deployed')) {
		const plan = args.find((a) => a.startsWith('--plan='))?.slice(7);
		if (!plan)
			throw new Error('--deployed needs --plan=free|paid, the account the worker runs on');
		for (const [id, result] of Object.entries(ran))
			deployedRuns[id] = {
				sha: result.sha,
				run: result.run,
				date: result.date,
				plan,
				rows: result.rows
			};
	}
	const merged = withExemptions(
		args.includes('--deployed')
			? recordDeployed(
					current(),
					corpus.rows,
					partial
						? mergeDeployedRuns(
								current(),
								deployedRuns,
								partialRows,
								new Date().toISOString()
							)
						: deployedRuns
				)
			: mergeResults(
					current(),
					corpus.rows,
					partial
						? mergePartialRuns(current(), ran, partialRows, new Date().toISOString())
						: ran
				),
		corpus.repos
	);
	writeFileSync(jsonPath, `${JSON.stringify(merged, null, '\t')}\n`);
	if (matrixPath !== undefined)
		writeFileSync(matrixPath, renderMatrix(merged, corpus, cmsSections(root)));
}

if (import.meta.main) await main();
