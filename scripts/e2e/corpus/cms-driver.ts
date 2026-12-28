/**
 * The seam between the corpus lane and a non-Drupal codebase: its row drivers, their context, and the
 * corpus files each CMS reads. The Drupal path does not use this module; its rows stay in `lane.ts`.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { RepoEntry, RowState } from './lane';

/** the codebases the corpus lane can drive */
export type CmsName = 'drupal' | 'wordpress' | 'joomla';

/** the capability rows, in corpus order; `config/corpus.yml` and the two CMS corpora each list them */
export const ROW_NAMES = [
	'install',
	'container build',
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
	'module workflow'
] as const;

/** one capability row's name */
export type RowName = (typeof ROW_NAMES)[number];

/** what one row driver reports; the state type is the lane's own, so a cell reads the same for every CMS */
export type RowOutcome = { state: RowState; note?: string };

/** an HTTP helper that keeps a cookie jar; `lane.ts` `Local` satisfies it as it stands */
export type CmsHttp = {
	/** the `cookie` header the helper sends on an authenticated request; a login driver sets it */
	cookie: string;
	/** a GET that follows same-site redirects; `via` names each hop, in order */
	reach(path: string, auth?: boolean, hops?: number): Promise<CmsReply>;
	/** a form-encoded POST, answered without following its redirect */
	post(path: string, fields: Record<string, string>): Promise<CmsReply>;
	/** a JSON POST, answered without following its redirect */
	json(path: string, body: unknown, headers?: Record<string, string>): Promise<CmsReply>;
};

/** the answer a request got: the response, its body read as text, and the hops a redirect took */
export type CmsReply = { res: Response; body: string; via?: string[] };

/** what a row driver is given; `owner` and `cookie` change during a run, so a row reads the current value */
export type RowContext = {
	/** the origin the site answers on */
	origin: string;
	/** the owner token; the install row sets it from the claim the site answers with */
	owner: string;
	/** the administrator account the lane logs in as */
	admin: { name: string; pass: string };
	/** the cookie-jar helper every row shares */
	http: CmsHttp;
	/** writes one step line to the run's output */
	step(line: string): void;
	/** milliseconds since the run began */
	elapsed(): number;
	/** the fixture entry, with its pins and the rows it exempts */
	fixture: CmsRepo;
	/** the account the run is on: `local`, or the Cloudflare plan of a deployed worker */
	plan: string;
	/** the Joomla version the site reports, set by the install row once it is logged in */
	running?: string;
};

/** the rows a fixture is judged on, read from its corpus file; the Drupal entry type satisfies it */
export type CmsRepo = Pick<
	RepoEntry,
	'id' | 'repo' | 'sha' | 'shape' | 'core' | 'assessment' | 'not_verifiable' | 'rows'
> & {
	install: string;
	licence?: string;
	/**
	 * a stock pack's tree: `default` is the locked release, `bare` drops its plugins and all but one theme;
	 * `project` installs a composer WordPress project through buildsmith in its own layout;
	 * a Joomla legacy fixture's source: `package` is its Full Package, `git` its commit plus composer's vendor
	 */
	tree?: 'default' | 'bare' | 'project' | 'package' | 'git';
	/** a project's own theme, which its install activates; the stock default is not in a project that drops it */
	theme?: string;
	package_url?: string;
	package_sha256?: string;
	/** packages installed in order through buildsmith; the install row reads each back by its element */
	packages?: {
		name: string;
		url: string;
		sha256: string;
		version: string;
		element: string;
		/** the rows also render this component's front and administrator pages */
		probe?: boolean;
		/** the view the front probe requests, for a component with no default view */
		view?: string;
		/** the name the manage view lists the extension under, when it is not the element's stem */
		title?: string;
	}[];
};

/** the rows and fixtures one corpus file lists */
export type CmsCorpus = { rows: string[]; repos: CmsRepo[] };

/** the row functions for one CMS; a row with no function reads `unknown` until its driver is built */
export type CmsRowDriver = {
	cms: CmsName;
	rows: Partial<Record<RowName, (ctx: RowContext) => Promise<RowOutcome>>>;
	/** runs once before the rows; a throw marks every row unknown with its message */
	prepare?(ctx: RowContext): Promise<void>;
};

/** the file each CMS reads its corpus from, relative to the worker root */
export const CORPUS_FILES: Readonly<Record<CmsName, string>> = {
	drupal: 'config/corpus.yml',
	wordpress: 'config/wp-corpus.yml',
	joomla: 'config/joomla-corpus.yml'
};

const WORKER_ROOT = join(import.meta.dirname, '..', '..', '..');

/** the CMS a `--cms=` value names; no value means Drupal, and an unknown name throws */
export function parseCms(raw: string | undefined): CmsName {
	if (raw === undefined || raw === '') return 'drupal';
	if (raw === 'drupal' || raw === 'wordpress' || raw === 'joomla') return raw;
	throw new Error(`unknown --cms ${raw}; valid values: drupal, wordpress, joomla`);
}

/**
 * Reads one CMS's corpus file. The Drupal file is returned as parsed; a WordPress or Joomla file has
 * its file-level `not_verifiable` merged into every fixture (a fixture's own entry wins), and its
 * `wordpress:` or `joomla:` version becomes `core`.
 */
export function loadCorpus(cms: CmsName, root: string = WORKER_ROOT): CmsCorpus {
	const raw = parse(readFileSync(join(root, CORPUS_FILES[cms]), 'utf8')) as Record<
		string,
		unknown
	>;
	if (cms === 'drupal') return raw as CmsCorpus;
	if (raw['cms'] !== cms)
		throw new Error(`${CORPUS_FILES[cms]} declares cms ${String(raw['cms'])}, not ${cms}`);
	const shared = (raw['not_verifiable'] ?? {}) as Record<string, string>;
	const rows = raw['rows'] as string[];
	const repos = (raw['repos'] as Record<string, unknown>[]).map((entry) => {
		const { wordpress, joomla, ...rest } = entry;
		const core = wordpress ?? joomla;
		if (typeof core !== 'string')
			throw new Error(`${String(entry['id'])}: no wordpress or joomla version`);
		return {
			...rest,
			core,
			not_verifiable: {
				...shared,
				...((entry['not_verifiable'] ?? {}) as Record<string, string>)
			}
		} as unknown as CmsRepo;
	});
	return { rows, repos };
}

/** the CMS whose corpus lists a fixture, or undefined when no corpus does */
export function cmsOfFixture(id: string, root: string = WORKER_ROOT): CmsName | undefined {
	for (const cms of ['drupal', 'wordpress', 'joomla'] as const)
		if (loadCorpus(cms, root).repos.some((r) => r.id === id)) return cms;
	return undefined;
}

/** the `name=value` pairs a response set, joined for the `cookie` header; empty when it set none */
export function cookiesOf(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(';')[0]!.trim())
		.filter((c) => c.includes('='))
		.join('; ');
}

/** the owner token a `/firstrun` claim answered with, or empty when the body carries none */
export function ownerTokenOf(body: string): string {
	try {
		return (JSON.parse(body) as { ownerToken?: string }).ownerToken ?? '';
	} catch {
		return '';
	}
}

/** the message of a thrown value, cut to the first 300 characters for a note */
export function noteOf(e: unknown): string {
	return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

/**
 * Runs the rows a fixture is judged on, in the order given, and returns each cell.
 *
 * A row in `exempt` is skipped and absent from the result, as the Drupal path leaves it. A row the
 * driver has no function for, or one that throws, reads `unknown` with a note; the run goes on.
 */
export async function driveRows(
	driver: CmsRowDriver,
	ctx: RowContext,
	rowNames: readonly string[],
	exempt: Readonly<Record<string, string>>
): Promise<Record<string, RowOutcome>> {
	const todo = rowNames.filter((row) => !Object.hasOwn(exempt, row));
	const out: Record<string, RowOutcome> = {};
	try {
		await driver.prepare?.(ctx);
	} catch (e) {
		for (const row of todo) out[row] = { state: 'unknown', note: noteOf(e) };
		return out;
	}
	for (const row of todo) {
		const run = driver.rows[row as RowName];
		if (run === undefined) {
			out[row] = { state: 'unknown', note: 'row driver not built' };
			continue;
		}
		try {
			out[row] = await run(ctx);
		} catch (e) {
			out[row] = { state: 'unknown', note: noteOf(e) };
		}
	}
	return out;
}
