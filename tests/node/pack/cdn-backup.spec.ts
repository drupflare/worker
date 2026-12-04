import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	ARCHIVED,
	BUCKET,
	committedBytes,
	driftBetween,
	fetchFromCdn,
	LEGACY_ORIGINS,
	MANIFEST_PATH,
	manifestFromDisk,
	mirrorProblems,
	ORIGIN,
	ORIGIN_FALLBACK,
	ORIGINS,
	pruneCandidates,
	refreshMirrors,
	verdictFor,
	withArchives,
	type CdnEntry,
	type CdnManifest
} from '../../../scripts/cdn/backup.ts';

/**
 * The backup of the two artifacts nothing regenerates.
 *
 * A backup that carries REGENERABLE output is how three divergent copies of
 * `assets/drupal/site.sqlite` came to exist with nothing marking one canonical, so the manifest's
 * contents are asserted here and not only its arithmetic.
 *
 * No network. `bun run backup:verify` does the HEAD pass and `.github/workflows/backup.yml` runs it.
 */

const temps: string[] = [];
function fixture(): string {
	const dir = mkdtempSync(join(tmpdir(), 'cdn-spec-'));
	temps.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const entry = (
	key: string,
	bytes = 10,
	sha256 = 'a'.repeat(64),
	md5 = 'b'.repeat(32)
): CdnEntry => ({ key, bytes, sha256, md5 });

const manifest = (keys: CdnEntry[]): CdnManifest => ({
	bucket: BUCKET,
	origin: ORIGIN,
	version: 1,
	keys,
	archived: []
});

describe('the manifest describes the tree', () => {
	it('walks a directory entry and digests every file twice', () => {
		const root = fixture();
		mkdirSync(join(root, 'vendor/static-o2'), { recursive: true });
		mkdirSync(join(root, 'assets/drupal'), { recursive: true });
		writeFileSync(join(root, 'vendor/static-o2/php8.3-worker.mjs'), 'glue');
		writeFileSync(join(root, 'vendor/.DS_Store'), 'noise');
		writeFileSync(join(root, 'assets/drupal/site.sqlite'), 'db');

		const built = manifestFromDisk(root);
		expect(built.keys.map((e) => e.key)).toEqual([
			'vendor/static-o2/php8.3-worker.mjs',
			'assets/drupal/site.sqlite'
		]);
		expect(built.keys[0]!.bytes).toBe(4);
		expect(built.keys[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
		// the md5 exists to be compared against an R2 ETag without downloading the object
		expect(built.keys[0]!.md5).toMatch(/^[0-9a-f]{32}$/);
		expect(built.bucket).toBe(BUCKET);
	});

	/**
	 * THE MECHANISM THAT MADE NINE GREEN RUNS VERIFY NOTHING.
	 *
	 * `manifestFromDisk()` walks `vendor/`, which exists only on a machine that ran
	 * `composer install`. The CLI called it unconditionally before dispatching on `--verify`, so
	 * every CI run threw here before its first HTTP HEAD; `backup.yml` piped through `tee` with no
	 * `pipefail` and reported the exit status of `tee`. The throw is CORRECT and is pinned so it
	 * stays loud: a walk that silently tolerated a missing `vendor/` would let `--upload` publish a
	 * manifest describing a tree that is not there, which is the worse failure of the two.
	 *
	 * What the fix changed is the CALL, not this: `--verify` reads the committed manifest and now
	 * never reaches the walk.
	 */
	it('throws on a tree with no vendor, which is the state every CI runner is in', () => {
		const root = fixture();
		mkdirSync(join(root, 'assets/drupal'), { recursive: true });
		writeFileSync(join(root, 'assets/drupal/site.sqlite'), 'db');
		expect(() => manifestFromDisk(root)).toThrow(/ENOENT|no such file/i);
	});

	it('reports added, removed and changed keys against a committed manifest', () => {
		const before = manifest([entry('vendor/a'), entry('vendor/b'), entry('vendor/c')]);
		const after = manifest([
			entry('vendor/a'),
			entry('vendor/c', 10, 'c'.repeat(64)),
			entry('vendor/d')
		]);
		expect(driftBetween(before, after)).toEqual({
			added: ['vendor/d'],
			removed: ['vendor/b'],
			changed: ['vendor/c']
		});
	});
});

describe('scoring a key against the bucket', () => {
	const local = entry('vendor/a', 100, 'a'.repeat(64), 'd'.repeat(32));

	it('passes only when the size and the ETag both match', () => {
		expect(verdictFor(local, 200, 100, `"${'d'.repeat(32)}"`)).toBe('ok');
		expect(verdictFor(local, 200, 100, `"${'e'.repeat(32)}"`)).toBe('etag-mismatch');
		expect(verdictFor(local, 200, 99, `"${'d'.repeat(32)}"`)).toBe('size-mismatch');
	});

	it('calls any non-200 missing', () => {
		expect(verdictFor(local, 404)).toBe('missing');
		expect(verdictFor(local, 403)).toBe('missing');
	});

	it('refuses to score a response with no content-length', () => {
		// the domain answers a default HEAD with content-encoding: zstd and no length, and comparing
		// nothing would report every key as a mismatch
		expect(verdictFor(local, 200)).toBe('no-length');
	});

	it('degrades to size-only for a multipart ETag, which is not an md5', () => {
		expect(verdictFor(local, 200, 100, '"abc-3"')).toBe('size-only');
		expect(verdictFor(local, 200, 100)).toBe('size-only');
	});
});

describe('an archive is a snapshot', () => {
	it('fails when a mirrored local file has moved on from the archived bytes', () => {
		const root = fixture();
		mkdirSync(join(root, 'assets/drupal'), { recursive: true });
		writeFileSync(join(root, 'assets/drupal/site.sqlite'), 'edited in place');
		const problems = mirrorProblems(root, [
			{ ...entry('snapshots/x'), mirrors: 'assets/drupal/site.sqlite', note: 'x' }
		]);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/no longer matches/);
	});

	it('moves a live mirrored entry to the bytes its file holds, and never a snapshot', () => {
		const root = fixture();
		mkdirSync(join(root, '.interp'), { recursive: true });
		writeFileSync(join(root, '.interp/php8.5.wasm'), 'new interpreter');
		const live = { ...entry('vendor/static-long64/x.wasm'), mirrors: '.interp/php8.5.wasm' };
		const snapshot = { ...entry('snapshots/x.abc'), mirrors: '.interp/php8.5.wasm' };
		const absent = { ...entry('vendor/static-long64/y.mjs'), mirrors: '.interp/missing.mjs' };
		const [movedLive, keptSnapshot, keptAbsent] = refreshMirrors(root, [
			{ ...live, note: 'x' },
			{ ...snapshot, note: 'x' },
			{ ...absent, note: 'x' }
		]);
		expect(movedLive?.bytes).toBe('new interpreter'.length);
		expect(movedLive?.sha256).toBe(
			createHash('sha256').update('new interpreter').digest('hex')
		);
		expect(keptSnapshot).toMatchObject({ bytes: 10, sha256: 'a'.repeat(64) });
		expect(keptAbsent).toMatchObject({ bytes: 10, sha256: 'a'.repeat(64) });
	});

	it('says nothing about a mirror that is absent, because an unbuilt tree is not a failure', () => {
		const root = fixture();
		expect(
			mirrorProblems(root, [
				{ ...entry('snapshots/x'), mirrors: '.interp/php8.5.wasm', note: 'x' }
			])
		).toEqual([]);
	});
});

describe('what the backup is allowed to contain', () => {
	const committed = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as CdnManifest;

	it('carries only paths nothing regenerates', () => {
		for (const { key } of committed.keys) {
			expect(
				key.startsWith('vendor/') || key === 'assets/drupal/site.sqlite',
				`${key} is regenerable; backing output up is what produced three divergent copies`
			).toBe(true);
		}
	});

	it('carries no pack, no interpreter frame and no driver asset', () => {
		const keys = committed.keys.map((e) => e.key).join('\n');
		for (const regenerable of [
			'assets/driver.json',
			'assets/drupal-pf/',
			'assets/drupal-sql/',
			'.zst'
		]) {
			expect(keys).not.toContain(regenerable);
		}
	});

	it('points at the bucket the recovery instructions name', () => {
		expect(committed.bucket).toBe('drupflare-cdn');
		expect(committed.origin).toBe('https://cdn.drupflare.com');
	});

	it('tries the drupflare domains first and keeps the old names as the last resort', () => {
		expect(ORIGINS.slice(0, 2)).toEqual([
			'https://cdn.drupflare.com',
			'https://cdn.drupflare.app'
		]);
		expect(ORIGINS.slice(2)).toEqual(LEGACY_ORIGINS);
		expect(LEGACY_ORIGINS.every((o) => o.includes('gmitch215'))).toBe(true);
		expect(new Set(ORIGINS).size).toBe(ORIGINS.length);
	});

	it('keeps every superseded site.sqlite lineage', () => {
		const lineages = ARCHIVED.filter((e) => e.key.includes('site.sqlite'));
		expect(lineages.length).toBeGreaterThanOrEqual(3);
		for (const lineage of lineages) {
			expect(lineage.md5).toMatch(/^[0-9a-f]{32}$/);
			expect(lineage.note.length).toBeGreaterThan(10);
		}
	});

	it('mirrors the shipping interpreter, whose upstream source expires', () => {
		const mirrored = ARCHIVED.filter((e) => e.mirrors?.startsWith('.interp/'));
		expect(mirrored.map((e) => e.key)).toEqual([
			'vendor/static-long64/php8.5-worker.mjs.wasm',
			'vendor/static-long64/php8.5-worker.mjs'
		]);
	});

	it('reads its archive list from the committed manifest', () => {
		expect(ARCHIVED).toEqual(committed.archived);
	});

	// an upload records what it archived; a key archived twice keeps the entry it was given first
	it('appends an upload archive to the list without replacing an entry already there', () => {
		const old = { key: 'snapshots/a.1', bytes: 1, sha256: 'x', md5: 'y', note: 'kept' };
		const next = withArchives(
			[old],
			[
				{ ...old, note: 'replaced' },
				{ key: 'snapshots/b.2', bytes: 2, sha256: 'z', md5: 'w', note: 'new' }
			]
		);
		expect(next.map((e) => [e.key, e.note])).toEqual([
			['snapshots/a.1', 'kept'],
			['snapshots/b.2', 'new']
		]);
	});
});

/**
 * THE SAME BUCKET UNDER A SECOND NAME.
 *
 * Some networks block a domain outright, and it can surface as
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE` rather than as anything that reads like a DNS policy -- so a
 * restore or a verify fails in a way that looks like the bucket is wrong. The mirror is tried only
 * on a TRANSPORT failure: a reachable origin answering 404 is an answer, and retrying it elsewhere
 * would hide real manifest drift.
 */
describe('the CDN mirror, tried when the documented origin cannot be reached', () => {
	it('keeps the documented origin first', () => {
		expect(ORIGINS[0]).toBe(ORIGIN);
		expect(ORIGIN).toBe('https://cdn.drupflare.com');
		expect(ORIGIN_FALLBACK).toBe('https://cdn.drupflare.app');
	});

	it('falls through to the mirror when the first origin throws', async () => {
		const tried: string[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			tried.push(url);
			if (url.startsWith(ORIGIN)) throw new Error('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
			return new Response('ok', { status: 200 });
		}) as typeof fetch;
		try {
			const res = await fetchFromCdn('some/key');
			expect(res.status).toBe(200);
		} finally {
			globalThis.fetch = original;
		}
		expect(tried).toHaveLength(2);
		expect(tried[1]?.startsWith(ORIGIN_FALLBACK)).toBe(true);
	});

	/** a 404 is an ANSWER; retrying it on the mirror would mask a manifest that has drifted */
	it('does NOT retry a reachable origin that answered', async () => {
		const tried: string[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			tried.push(String(input));
			return new Response('no', { status: 404 });
		}) as typeof fetch;
		try {
			expect((await fetchFromCdn('missing/key')).status).toBe(404);
		} finally {
			globalThis.fetch = original;
		}
		expect(tried).toHaveLength(1);
	});

	it('names the failure when no origin answers at all', async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new Error('offline');
		}) as unknown as typeof fetch;
		try {
			await expect(fetchFromCdn('k')).rejects.toThrow(/no CDN origin answered/);
		} finally {
			globalThis.fetch = original;
		}
	});
});

/**
 * The one refusal an upload keeps, now that replacing bytes archives them first.
 *
 * An archive preserves what is being REPLACED and says nothing about what is going UP. For a tracked
 * artifact git decides what is canonical, so a dirty working copy would put bytes in the bucket that
 * no commit records -- and `assets/drupal/site.sqlite` is hand-trimmed with its recipe written down
 * nowhere, which is the file where that is unrecoverable.
 */
describe('a tracked artifact may only be published from a commit', () => {
	const repo = mkdtempSync(join(tmpdir(), 'cdn-git-'));
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });

	afterAll(() => rmSync(repo, { recursive: true, force: true }));

	it('reads a committed file as publishable and a dirty one as not', () => {
		git('init', '-q');
		git('config', 'user.email', 't@t');
		git('config', 'user.name', 't');
		writeFileSync(join(repo, 'artifact.bin'), 'one');
		git('add', 'artifact.bin');
		git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'add');
		expect(committedBytes(repo, 'artifact.bin')).toBe(true);

		writeFileSync(join(repo, 'artifact.bin'), 'two');
		expect(committedBytes(repo, 'artifact.bin')).toBe(false);

		// and an unrelated dirty file does not refuse this one, or every backup would stop
		writeFileSync(join(repo, 'other.bin'), 'x');
		git('-c', 'commit.gpgsign=false', 'commit', '-qam', 'commit the artifact');
		expect(committedBytes(repo, 'artifact.bin')).toBe(true);
	});

	it('lists only snapshots older than the newest five of a lineage and never a kept one', () => {
		const snap = (name: string, extra: object = {}) => ({
			...entry(`snapshots/site.sqlite.${name.repeat(12).slice(0, 12)}`),
			note: 'x',
			...extra
		});
		const list = ['0', '1', '2', '3', '4', '5', '6', '7'].map((n) => snap(n));
		list[0] = snap('0', { keep: true });
		const doomed = pruneCandidates(list).map((e) => e.key);
		expect(doomed).toEqual([list[1]!.key, list[2]!.key]);
		expect(pruneCandidates(list.slice(0, 5))).toEqual([]);
	});

	it('never lists a mirror, a pinned lineage outside snapshots or a different lineage', () => {
		const other = { ...entry('snapshots/php8.5-worker.mjs.abcdefabcdef'), note: 'x' };
		const pinned = { ...entry('vendor/static-control85/php8.5-worker.mjs'), note: 'x' };
		const mirrored = {
			...entry('snapshots/site.sqlite.111111111111'),
			note: 'x',
			mirrors: 'assets/drupal/site.sqlite'
		};
		const six = Array.from({ length: 6 }, (_, i) => ({
			...entry(`snapshots/site.sqlite.${String(i).repeat(12)}`),
			note: 'x'
		}));
		const doomed = pruneCandidates([other, pinned, mirrored, ...six]).map((e) => e.key);
		expect(doomed).toEqual([six[0]!.key]);
	});

	it('does not refuse where there is no git at all, since that is not evidence of an edit', () => {
		const bare = mkdtempSync(join(tmpdir(), 'cdn-nogit-'));
		try {
			expect(committedBytes(bare, 'anything.bin')).toBe(true);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});
});
