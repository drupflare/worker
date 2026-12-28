/**
 * Git's smart HTTP protocol, the transport every remote speaks; the floor under the provider
 * adapters in `git/provider.ts`, so a self-hosted Gitea, a bare repository or a mirror all work.
 * @module
 */
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import {
	encodePacket,
	flush,
	joinPackets,
	parseCommitObject,
	parseTreeObject,
	readPack
} from '@drupflare/buildsmith/git';
import { createMemoryBlobStore } from '@drupflare/buildsmith/storage';

const decoder = new TextDecoder();

// #region pkt-line

/** one parsed pkt-line */
export interface PktLine {
	/** null for a flush (0000) or delimiter (0001) packet */
	text: string | null;
	kind: 'data' | 'flush' | 'delim';
}

/** reads pkt-lines from `start` until a stop, returning where the framing ended */
export function readPktLines(
	src: Uint8Array,
	start = 0,
	stop?: (line: PktLine) => boolean
): { lines: PktLine[]; end: number } {
	const lines: PktLine[] = [];
	let at = start;
	while (at + 4 <= src.length) {
		const header = decoder.decode(src.subarray(at, at + 4));
		if (!/^[0-9a-fA-F]{4}$/.test(header)) break;
		const length = parseInt(header, 16);
		if (length === 0) {
			at += 4;
			lines.push({ text: null, kind: 'flush' });
			if (stop?.({ text: null, kind: 'flush' })) return { lines, end: at };
			continue;
		}
		if (length === 1) {
			at += 4;
			lines.push({ text: null, kind: 'delim' });
			continue;
		}
		if (length < 4 || at + length > src.length) break;
		const line: PktLine = {
			text: decoder.decode(src.subarray(at + 4, at + length)),
			kind: 'data'
		};
		at += length;
		lines.push(line);
		if (stop?.(line)) return { lines, end: at };
	}
	return { lines, end: at };
}

// #endregion

// #region ref discovery

/** what `info/refs` advertised */
export interface Advertisement {
	/** ref name to sha, `HEAD` included when the server advertises it */
	refs: Map<string, string>;
	capabilities: string[];
	/** what `HEAD` points at, from the `symref=` capability */
	defaultBranch: string | undefined;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * Parses `GET /info/refs?service=git-upload-pack`.
 *
 * Tolerates the `# service=` banner being present or absent (a dumb-HTTP mirror omits it).
 */
export function parseAdvertisement(body: Uint8Array): Advertisement {
	const refs = new Map<string, string>();
	let capabilities: string[] = [];
	let defaultBranch: string | undefined;

	for (const line of readPktLines(body).lines) {
		if (line.text === null) continue;
		const text = line.text.replace(/\n$/, '');
		if (text.startsWith('#')) continue;
		if (text.startsWith('version ')) continue;

		const [refPart = '', capPart] = text.split('\0');
		if (capPart !== undefined && capabilities.length === 0) {
			capabilities = capPart.split(' ').filter((c) => c !== '');
			for (const cap of capabilities) {
				if (cap.startsWith('symref=HEAD:refs/heads/')) {
					defaultBranch = cap.slice('symref=HEAD:refs/heads/'.length);
				}
			}
		}
		const space = refPart.indexOf(' ');
		if (space !== 40) continue;
		const sha = refPart.slice(0, 40);
		const name = refPart.slice(41);
		// a peeled tag: `refs/tags/v1^{}` is the commit the tag points at, which is what we want
		if (SHA.test(sha) && name !== '') refs.set(name, sha);
	}
	return { refs, capabilities, defaultBranch };
}

/** the sha one branch is at, tolerating a caller who passed a full ref or a bare name */
export function refSha(ad: Advertisement, branch: string): string | undefined {
	return (
		ad.refs.get(branch) ??
		ad.refs.get(`refs/heads/${branch}`) ??
		ad.refs.get(`refs/tags/${branch}^{}`) ??
		ad.refs.get(`refs/tags/${branch}`) ??
		(SHA.test(branch) ? branch : undefined)
	);
}

/** branch names, without the `refs/heads/` prefix */
export function branchNames(ad: Advertisement): string[] {
	return [...ad.refs.keys()]
		.filter((r) => r.startsWith('refs/heads/'))
		.map((r) => r.slice('refs/heads/'.length))
		.sort();
}

/** open pull/merge request head refs, which every provider publishes under its own namespace */
export function requestRefs(ad: Advertisement): { id: string; ref: string; sha: string }[] {
	const out: { id: string; ref: string; sha: string }[] = [];
	for (const [ref, sha] of ad.refs) {
		const match =
			/^refs\/pull\/(\d+)\/head$/.exec(ref) ??
			/^refs\/merge-requests\/(\d+)\/head$/.exec(ref);
		if (match) out.push({ id: match[1] as string, ref, sha });
	}
	return out.sort((a, b) => Number(b.id) - Number(a.id));
}

// #endregion

// #region fetching

/**
 * The `POST /git-upload-pack` body for a shallow single-commit fetch.
 *
 * `side-band-64k` is not requested: the server then writes the packfile raw after the NAK, which
 * removes a demux stage.
 */
export function uploadPackRequest(want: string, depth = 1): Uint8Array {
	const caps = 'ofs-delta no-progress agent=drupflare/1';
	const parts = [encodePacket(`want ${want} ${caps}\n`)];
	if (depth > 0) parts.push(encodePacket(`deepen ${depth}\n`));
	parts.push(flush, encodePacket('done\n'));
	return joinPackets(parts);
}

/** skips the shallow/NAK preamble and returns where the packfile begins */
export function packOffset(body: Uint8Array): number {
	const magic = (at: number) =>
		body[at] === 0x50 &&
		body[at + 1] === 0x41 &&
		body[at + 2] === 0x43 &&
		body[at + 3] === 0x4b;
	if (magic(0)) return 0;

	let at = 0;
	while (at + 4 <= body.length) {
		if (magic(at)) return at;
		const { lines, end } = readPktLines(body, at, () => true);
		if (end === at) break;
		at = end;
		const text = lines[lines.length - 1]?.text ?? null;
		if (text !== null && /^(NAK|ACK)/.test(text) && magic(at)) return at;
	}
	throw new Error('git: no packfile in the upload-pack response');
}

// #endregion

// #region packfile

/** the four git object kinds */
export type GitObjectType = 'commit' | 'tree' | 'blob' | 'tag';

/** a resolved object */
export interface GitObject {
	type: GitObjectType;
	data: Uint8Array;
}

/** a parsed packfile */
export interface Packfile {
	/** every object, keyed by its sha */
	objects: Map<string, GitObject>;
	count: number;
}

/**
 * Reads a packfile into an object map through buildsmith's pack reader, which resolves both delta
 * forms and checks the trailer digest.
 *
 * An object over buildsmith's 64 MiB cap is not kept, so it fails here rather than vanishing from the
 * tree.
 */
export async function parsePackfile(pack: Uint8Array, at = 0): Promise<Packfile> {
	if (decoder.decode(pack.subarray(at, at + 4)) !== 'PACK') {
		throw new Error('git: not a packfile');
	}
	const bytes = pack.subarray(at);
	const input = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
	const spill = createMemoryBlobStore();
	const meter = new BudgetMeter(defaultBudget('latency'));
	const objects = new Map<string, GitObject>();
	let count = 0;
	for await (const object of readPack(input, { meter, spill })) {
		if (object.data === undefined) {
			throw new Error(`git: object ${object.oid} is over the size cap`);
		}
		objects.set(object.oid, { type: object.type, data: object.data });
		count++;
	}
	return { objects, count };
}

// #endregion

// #region the working tree

/** one file of a flattened commit */
export interface WorkingFile {
	path: string;
	bytes: Uint8Array;
	/** `100755` for an executable (Drupal never needs it, a diff should notice) */
	mode: string;
}

/**
 * Flattens a commit into the files it contains.
 *
 * Submodules (`160000`) and symlinks (`120000`) are skipped (a symlink written as a regular file
 * is a silently wrong tree).
 */
export function readWorkingTree(pack: Packfile, commitSha: string): WorkingFile[] {
	const commit = pack.objects.get(commitSha);
	if (commit === undefined) throw new Error(`git: ${commitSha.slice(0, 12)} is not in the pack`);
	const rootSha = commit.type === 'commit' ? parseCommitObject(commit.data).tree : commitSha;

	const files: WorkingFile[] = [];
	const walk = (sha: string, prefix: string): void => {
		const tree = pack.objects.get(sha);
		if (tree === undefined || tree.type !== 'tree') return;
		for (const entry of parseTreeObject(tree.data)) {
			const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
			if (entry.mode === '40000' || entry.mode === '040000') {
				walk(entry.oid, path);
				continue;
			}
			if (entry.mode !== '100644' && entry.mode !== '100755') continue;
			const blob = pack.objects.get(entry.oid);
			if (blob !== undefined) files.push({ path, bytes: blob.data, mode: entry.mode });
		}
	};
	walk(rootSha, '');
	return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

// #endregion

// #region the two HTTP calls

/** a remote reachable over smart HTTP */
export interface SmartRemote {
	/** the clone URL, with or without `.git` */
	url: string;
	/** Basic auth, which is what every provider accepts over HTTPS for a PAT */
	username?: string;
	token?: string;
}

function smartHeaders(remote: SmartRemote, extra: Record<string, string> = {}): Headers {
	const headers = new Headers({ 'user-agent': 'git/2.40.0 drupflare', ...extra });
	if (remote.token) {
		const user = remote.username && remote.username !== '' ? remote.username : 'x-access-token';
		headers.set('authorization', `Basic ${btoa(`${user}:${remote.token}`)}`);
	}
	return headers;
}

/** the base URL git talks to: the clone URL with trailing slashes dropped and `.git` appended */
export function smartBase(url: string): string {
	const trimmed = url.trim().replace(/\/+$/, '');
	return trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`;
}

/** the poll: a few hundred bytes, and no packfile when nothing moved */
export async function discoverRefs(
	remote: SmartRemote,
	fetchImpl: typeof fetch = fetch
): Promise<Advertisement> {
	const url = `${smartBase(remote.url)}/info/refs?service=git-upload-pack`;
	const res = await fetchImpl(url, { headers: smartHeaders(remote) });
	if (!res.ok) throw new Error(`git: ref discovery answered ${res.status}`);
	return parseAdvertisement(new Uint8Array(await res.arrayBuffer()));
}

/** the fetch: one commit deep, one branch, and the working tree it carries */
export async function fetchCommit(
	remote: SmartRemote,
	sha: string,
	fetchImpl: typeof fetch = fetch,
	depth = 1
): Promise<WorkingFile[]> {
	const res = await fetchImpl(`${smartBase(remote.url)}/git-upload-pack`, {
		method: 'POST',
		headers: smartHeaders(remote, {
			'content-type': 'application/x-git-upload-pack-request',
			accept: 'application/x-git-upload-pack-result'
		}),
		body: uploadPackRequest(sha, depth)
	});
	if (!res.ok) throw new Error(`git: upload-pack answered ${res.status}`);
	const body = new Uint8Array(await res.arrayBuffer());
	const pack = await parsePackfile(body, packOffset(body));
	return readWorkingTree(pack, sha);
}

// #endregion
