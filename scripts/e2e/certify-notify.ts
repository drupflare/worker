#!/usr/bin/env bun
/**
 * Comments on the worker commit under test when a scheduled certification fails on it. One comment
 * per commit carries every failing fixture and plan; a rerun adds only the lines it is missing.
 *
 *   bun scripts/e2e/certify-notify.ts --records=<dir> --repo=<owner/name> --sha=<commit> --run-url=<url>
 *
 * Needs `GITHUB_TOKEN`. A record counts as a failure when a row it should carry did not pass; a
 * diagnostic run and a free run that hit a limit the paid plan raises do not.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { failingRows, rowsFor, type CertRecord } from './certification';

/** the hidden first line that marks this script's comment on a commit */
export const MARKER = '<!-- drupflare-certify-failures -->';

const HEADER =
	'Certification failed on this commit. Each line names a fixture and its plan, then the rows that did not pass.';

export type Failure = { fixture: string; plan: string; rows: string[] };

export type Comment = { id: number; body: string; created_at: string };

export type CommentApi = {
	list(): Promise<Comment[]>;
	create(body: string): Promise<void>;
	update(id: number, body: string): Promise<void>;
};

type Corpus = { rows: string[]; repos: { id: string; not_verifiable?: Record<string, string> }[] };

const listLine = (f: Failure): string => `- ${f.fixture} (${f.plan}): ${f.rows.join(', ')}`;

const keyOf = (line: string): string | undefined => {
	const m = /^- (.+?) \((\w+)\): /.exec(line);
	return m ? `${m[1]} (${m[2]})` : undefined;
};

/** the failing records of a run, with the runs a free limit excuses and the diagnostic runs left out */
export function failuresOf(records: readonly CertRecord[], corpus: Corpus): Failure[] {
	return records.flatMap((r) => {
		if (r.experiment || r.limited) return [];
		const repo = corpus.repos.find((x) => x.id === r.fixture);
		if (!repo) return [];
		const rows = failingRows(r, rowsFor(corpus.rows, repo));
		return rows.length > 0 ? [{ fixture: r.fixture, plan: r.plan, rows }] : [];
	});
}

/**
 * The comment for a commit after this run. No existing comment gets one listing every failure. An
 * existing comment that already lists every failure is left alone. Otherwise the comment gains only
 * the missing lines and this run's link, and every byte it held stays.
 */
export function mergeFailureComment(
	existingBody: string | undefined,
	failures: Failure[],
	runUrl: string
): { action: 'none' | 'create' | 'update'; body: string } {
	if (failures.length === 0) return { action: 'none', body: existingBody ?? '' };
	if (existingBody === undefined) {
		const body = [MARKER, HEADER, '', ...failures.map(listLine), '', `Run: ${runUrl}`];
		return { action: 'create', body: body.join('\n') };
	}
	const listed = new Set(
		existingBody
			.split('\n')
			.map(keyOf)
			.filter((k) => k !== undefined)
	);
	const missing = failures.filter((f) => !listed.has(`${f.fixture} (${f.plan})`));
	if (missing.length === 0) return { action: 'none', body: existingBody };
	const tail = missing.map(listLine);
	if (!existingBody.includes(runUrl)) tail.push(`Run: ${runUrl}`);
	const sep = existingBody.endsWith('\n') ? '' : '\n';
	return { action: 'update', body: `${existingBody}${sep}${tail.join('\n')}` };
}

/** the oldest comment that opens with the marker, so a race between two runs never makes a third */
export function pickOldest(comments: readonly Comment[]): Comment | undefined {
	return comments
		.filter((c) => c.body.split('\n')[0] === MARKER)
		.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)[0];
}

/** reads the commit's comments, then creates or updates the marked one; returns what it did */
export async function notifyFailures(
	api: CommentApi,
	failures: Failure[],
	runUrl: string
): Promise<'none' | 'create' | 'update'> {
	if (failures.length === 0) return 'none';
	const existing = pickOldest(await api.list());
	const merged = mergeFailureComment(existing?.body, failures, runUrl);
	if (merged.action === 'create') await api.create(merged.body);
	if (merged.action === 'update') await api.update(existing!.id, merged.body);
	return merged.action;
}

/** the GitHub REST calls for one commit's comments */
export function githubApi(repo: string, sha: string, token: string, fetcher = fetch): CommentApi {
	const base = `https://api.github.com/repos/${repo}/commits/${sha}/comments`;
	const headers = {
		accept: 'application/vnd.github+json',
		authorization: `Bearer ${token}`,
		'x-github-api-version': '2022-11-28'
	};
	const send = async (url: string, method: string, body?: unknown) => {
		const res = await fetcher(url, {
			method,
			headers: {
				...headers,
				...(body === undefined ? {} : { 'content-type': 'application/json' })
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		});
		if (!res.ok) throw new Error(`${method} ${url} answered ${res.status}`);
		return res;
	};
	return {
		async list() {
			return (await send(`${base}?per_page=100`, 'GET')).json() as Promise<Comment[]>;
		},
		async create(body) {
			await send(base, 'POST', { body });
		},
		async update(id, body) {
			await send(`https://api.github.com/repos/${repo}/comments/${id}`, 'PATCH', { body });
		}
	};
}

function readRecords(dir: string): CertRecord[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((f) => f.endsWith('.json') && !f.endsWith('.enables.json'))
		.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as CertRecord)
		.filter(
			(r) => typeof r?.fixture === 'string' && typeof r.rows === 'object' && r.rows !== null
		);
}

if (import.meta.main) {
	const argOf = (name: string) =>
		process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
	const records = argOf('records');
	const repo = argOf('repo');
	const sha = argOf('sha');
	const runUrl = argOf('run-url');
	const token = process.env['GITHUB_TOKEN'];
	if (!records || !repo || !sha || !runUrl)
		throw new Error('--records, --repo, --sha and --run-url are required');
	const corpus = parse(
		readFileSync(join(import.meta.dirname, '..', '..', 'config', 'corpus.yml'), 'utf8')
	) as Corpus;
	const failures = failuresOf(readRecords(records), corpus);
	if (failures.length === 0) {
		console.log('no certification failed on this commit');
	} else {
		if (!token) throw new Error('GITHUB_TOKEN is required to comment on a failure');
		const action = await notifyFailures(githubApi(repo, sha, token), failures, runUrl);
		console.log(
			`commit ${sha}: ${action} the failure comment for ${failures.length} fixture plan(s)`
		);
	}
}
