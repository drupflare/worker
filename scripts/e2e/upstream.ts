import { spawnSync } from 'node:child_process';

/** what one repository is certified at, and its newest stable release tag, from `git ls-remote` */
export type Upstream = {
	/** the newest stable tag's commit; else the corpus's pinned one, else HEAD */
	head: string;
	/** the default branch name; absent when HEAD is detached */
	branch?: string;
	/** the highest stable release tag, `v?` plus dotted digits */
	tag?: string;
	/** the commit the tag names, peeled when the tag is annotated */
	tag_commit?: string;
	/** the committer date of HEAD, ISO 8601; absent when it could not be read */
	pushed_at?: string;
};

const STABLE = /^v?\d+(\.\d+)*$/;

/** the environment variable that pins a fixture's clone to one commit for a run */
export const shaEnv = (id: string): string => `CORPUS_SHA_${id.toUpperCase()}`;

/** `git ls-remote` for a repository's HEAD and its tags, as the text git prints */
export function lsRemoteGit(repoUrl: string): string {
	const r = spawnSync('git', ['ls-remote', '--symref', repoUrl, 'HEAD', 'refs/tags/*'], {
		encoding: 'utf8',
		timeout: 60_000
	});
	if (r.status !== 0)
		throw new Error(`git ls-remote ${repoUrl} exited ${r.status}: ${r.stderr.trim()}`);
	return r.stdout;
}

const byVersionDesc = (a: string, b: string): number => {
	const x = a.replace(/^v/, '').split('.').map(Number);
	const y = b.replace(/^v/, '').split('.').map(Number);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (y[i] ?? 0) - (x[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
};

/** the upstream state a `git ls-remote --symref` answer holds, or undefined when it names no HEAD */
export function parseUpstream(out: string): Upstream | undefined {
	let head: string | undefined;
	let branch: string | undefined;
	const tags = new Map<string, { sha: string; peeled?: string }>();
	for (const line of out.split('\n')) {
		const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
		const sha = /^([0-9a-f]{40})\tHEAD$/.exec(line);
		const tag = /^([0-9a-f]{40})\trefs\/tags\/(\S+?)(\^\{\})?$/.exec(line);
		if (symref) branch = symref[1];
		else if (sha) head = sha[1];
		else if (tag) {
			const entry = tags.get(tag[2]!) ?? { sha: '' };
			if (tag[3]) entry.peeled = tag[1]!;
			else entry.sha = tag[1]!;
			tags.set(tag[2]!, entry);
		}
	}
	if (!head) return undefined;
	const top = [...tags.keys()].filter((name) => STABLE.test(name)).sort(byVersionDesc)[0];
	const picked = top === undefined ? undefined : tags.get(top);
	return {
		head,
		...(branch ? { branch } : {}),
		...(top && picked ? { tag: top, tag_commit: picked.peeled ?? picked.sha } : {})
	};
}

/** the committer date of a commit on GitHub, or undefined when GitHub does not answer with one */
export async function githubCommitDate(
	repoUrl: string,
	sha: string,
	fetcher: typeof fetch = fetch
): Promise<string | undefined> {
	const path = new URL(repoUrl).pathname.replace(/\.git$/, '');
	const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
	const token = process.env['GITHUB_TOKEN'];
	if (token) headers.authorization = `Bearer ${token}`;
	const res = await fetcher(`https://api.github.com/repos${path}/commits/${sha}`, { headers });
	if (!res.ok) return undefined;
	const body = (await res.json()) as { commit?: { committer?: { date?: string } } };
	return body.commit?.committer?.date;
}

/**
 * The upstream state of each fixture, with the committer date of its HEAD. Throws naming the fixture
 * when one has no HEAD, so a plan or an aggregate never runs on a partial set.
 */
export async function resolveHeads(
	repos: readonly { id: string; repo: string; sha?: string }[],
	lsRemote: (repoUrl: string) => string = lsRemoteGit,
	commitDate: (repoUrl: string, sha: string) => Promise<string | undefined> = githubCommitDate
): Promise<Record<string, Upstream>> {
	const heads: Record<string, Upstream> = {};
	for (const r of repos) {
		const up = parseUpstream(lsRemote(r.repo));
		if (!up) throw new Error(`${r.id}: ${r.repo} has no HEAD to certify`);
		// a release is what is certified; a development head can be broken on its own
		const pinned = /^[0-9a-f]{40}$/.test(r.sha ?? '') ? r.sha : undefined;
		const head = up.tag_commit ?? pinned ?? up.head;
		const { branch, ...rest } = up;
		const target = { ...rest, head, ...(head === up.head && branch ? { branch } : {}) };
		const pushed = await commitDate(r.repo, head);
		heads[r.id] = pushed ? { ...target, pushed_at: pushed } : target;
	}
	return heads;
}
