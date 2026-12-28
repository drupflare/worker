import { applyPatch } from '@drupflare/buildsmith/archive';
import { ensureAnachron } from '../ops/anachron-runtime';
import { applyCorePatch, packRewrite } from '../ops/composer/core-patch';
import {
	LOCK_TABLE_SQL,
	type LockEntry,
	type LockPatch,
	majorMinor,
	readLock,
	sessionId,
	SKIPPED_FILES_PER_PACKAGE,
	skipReason,
	zipComment
} from '../ops/composer/lock-install';
import {
	admitsCore,
	checkArchiveDigest,
	distOf,
	INSTALL_BATCH,
	type PackageAutoload,
	splitByFile,
	unmountedWhy,
	unpackArchive,
	type UnpackResult
} from '../ops/composer/package-install';
import {
	SHIPPED_CORE_VERSION,
	SHIPPED_LOCK_VERSIONS,
	SHIPPED_PROVIDES
} from '../ops/composer/shipped-lock';
import { fullSource, markerKeys, releaseParts, splitSource } from '../ops/module/parts';
import { enabledExtensions } from '../ops/reconcile';
import type { SitePhpDurableObject } from '../site-do';
import { BodyLimitExceeded, bodyLimitFor, readBounded } from '../site/guards';
import { errorMessage } from '../util/errors';
import { bytesToHex } from '../util/hex';
import { jsonError } from '../util/reply';
import { firstRow } from '../util/sql';
import { changeModuleFiles, trustedEntries } from './module-files';
import { containerAffectedBy, extensionOfPath, storePackageFiles } from './packages';

/** subrequests one window may make: the platform allows 50 per invocation, and a window stops short of it */
const WINDOW_FETCH_CAP = 45;

/** the largest patch the worker will hold, and how long one patch fetch may take */
const PATCH_BYTE_CAP = 1024 * 1024;
const PATCH_TIMEOUT_MS = 15_000;

/** where the shipped version of a core file is read from, under a release tag */
const CORE_SOURCE = 'https://git.drupalcode.org/project/drupal/-/raw';

/** what became of a package's patches: the sha256 of each applied one, and the rest with why */
type PatchOutcome = {
	applied: string[];
	failed: { description: string; reason: string }[];
	skipped: { description: string; reason: string }[];
	/** hunks on files the mount does not ship; they lose nothing at run time, so they are not a failure */
	notNeeded?: { description: string; reason: string; whole: boolean }[];
};

type Session = {
	id: string;
	profile: string | null;
	total: number;
	state: string;
	cursor: number;
	extensions: number;
	cache: string | null;
};

type Ledger = {
	seq: number;
	package: string;
	version: string;
	state: string;
	detail: string;
	files: number;
	owned: number;
	prior_autoload: string | null;
	patches: string;
};

/** the patch outcome a ledger row holds, or undefined when the lock named none for it */
function outcomeOf(text: string): PatchOutcome | undefined {
	return text === '' ? undefined : (JSON.parse(text) as PatchOutcome);
}

/** the sha256 list a ledger row's applied patches came to, as the lock would name them */
function appliedDigest(text: string): string {
	return outcomeOf(text)?.applied.join(',') ?? '';
}

const SHIPPED = {
	versions: SHIPPED_LOCK_VERSIONS,
	provides: SHIPPED_PROVIDES,
	core: SHIPPED_CORE_VERSION
};

function ensureTables(site: SitePhpDurableObject): void {
	for (const statement of LOCK_TABLE_SQL) site.sql.exec(statement);
	const columns = site.sql
		.exec<{ name: string }>("SELECT name FROM pragma_table_info('cfw_lock_package')")
		.toArray();
	if (!columns.some((c) => c.name === 'patches')) {
		site.sql.exec("ALTER TABLE cfw_lock_package ADD COLUMN patches TEXT NOT NULL DEFAULT ''");
	}
}

function readSession(site: SitePhpDurableObject, id: string): Session | undefined {
	return firstRow(
		site.sql.exec<Session>(
			'SELECT id, profile, total, state, cursor, extensions, cache FROM cfw_lock_session WHERE id = ?',
			id
		)
	);
}

function ledgerRows(site: SitePhpDurableObject, id: string): Ledger[] {
	return site.sql
		.exec<Ledger>(
			`SELECT seq, package, version, state, detail, files, owned, prior_autoload, patches
         FROM cfw_lock_package WHERE session = ? ORDER BY seq`,
			id
		)
		.toArray();
}

/** the lock's own names and the patches it sent, when it sent any */
type LockView = { names: Set<string>; patches: Record<string, LockPatch[]> };

/** every patch the session's rows report, plus the ones naming a package the lock does not hold */
function patchesView(rows: Ledger[], lock: LockView) {
	const view = {
		applied: 0,
		failed: [] as { package: string; description: string; reason: string }[],
		skipped: [] as { package: string; description: string; reason: string }[],
		notNeeded: [] as { package: string; description: string; reason: string; whole: boolean }[]
	};
	for (const row of rows) {
		const outcome = outcomeOf(row.patches);
		if (outcome === undefined) continue;
		view.applied += outcome.applied.length;
		for (const f of outcome.failed) view.failed.push({ package: row.package, ...f });
		for (const s of outcome.skipped) view.skipped.push({ package: row.package, ...s });
		for (const n of outcome.notNeeded ?? [])
			view.notNeeded.push({ package: row.package, ...n });
	}
	for (const [name, list] of Object.entries(lock.patches)) {
		if (lock.names.has(name)) continue;
		for (const p of list) {
			view.skipped.push({
				package: name,
				description: p.description,
				reason: 'the lock does not name this package'
			});
		}
	}
	return view;
}

/** the answer a caller loops on: everything the session holds, so a repeat reads the same */
function report(
	site: SitePhpDurableObject,
	id: string,
	reached: number,
	lock?: LockView
): Response {
	const session = readSession(site, id) as Session;
	const rows = ledgerRows(site, id);
	const installed = rows
		.filter((r) => r.state === 'installed' || r.state === 'reused')
		.map((r) => ({
			name: r.package,
			version: r.version,
			files: r.files,
			reused: r.state === 'reused',
			verified: r.detail
		}));
	const skipped = rows
		.filter((r) => r.state === 'skipped')
		.map((r) => ({ name: r.package, version: r.version, reason: r.detail }));
	const failed = rows
		.filter((r) => r.state === 'failed')
		.map((r) => ({ name: r.package, version: r.version, error: r.detail }));
	const names = new Map(rows.map((r) => [r.seq, r.package]));
	const skippedFiles = site.sql
		.exec<{ seq: number; path: string; why: string }>(
			'SELECT seq, path, why FROM cfw_lock_skipped WHERE session = ? ORDER BY seq, path',
			id
		)
		.toArray()
		.map((r) => ({ package: names.get(r.seq) ?? '', path: r.path, why: r.why }));
	const done = session.state === 'done';
	return Response.json(
		{
			ok: failed.length === 0,
			session: id,
			done,
			cursor: reached,
			total: session.total,
			profile: session.profile,
			installed,
			skipped,
			skippedFiles,
			failed,
			patches: lock === undefined ? 'not applied' : patchesView(rows, lock),
			cache: session.cache
		},
		{ status: failed.length === 0 ? 200 : 502 }
	);
}

/** fetches one patch and checks its sha256; the bytes are held in memory and never stored */
async function fetchPatch(
	patch: LockPatch
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
	try {
		const res = await fetch(patch.url, {
			headers: { 'user-agent': 'drupflare' },
			signal: AbortSignal.timeout(PATCH_TIMEOUT_MS)
		});
		if (!res.ok) return { ok: false, reason: `patch fetch answered ${res.status}` };
		const big = 'patch is larger than 1 MiB';
		if (Number(res.headers.get('content-length') ?? 0) > PATCH_BYTE_CAP)
			return { ok: false, reason: big };
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.length > PATCH_BYTE_CAP) return { ok: false, reason: big };
		const digest = bytesToHex(
			await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
		);
		if (digest !== patch.sha256) return { ok: false, reason: 'sha256 mismatch' };
		return { ok: true, text: new TextDecoder().decode(bytes) };
	} catch (e) {
		return { ok: false, reason: `patch fetch failed: ${errorMessage(e)}` };
	}
}

/**
 * Applies a package's patches in listed order to its unpacked files. A patch that fails changes
 * nothing, and the package installs with the ones that applied.
 */
async function applyPatches(
	unpacked: UnpackResult,
	mount: string,
	patches: readonly LockPatch[]
): Promise<PatchOutcome> {
	const outcome: PatchOutcome = { applied: [], failed: [], skipped: [] };
	const prefix = `${mount}/`;
	const original = new Map<string, string>();
	for (const file of unpacked.files) {
		try {
			original.set(
				file.path.slice(prefix.length),
				new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes)
			);
		} catch {
			// binary, so no text patch can target it
		}
	}
	let working = original;
	for (const patch of patches) {
		const fetched = await fetchPatch(patch);
		if (!fetched.ok) {
			outcome.failed.push({ description: patch.description, reason: fetched.reason });
			continue;
		}
		const pieces = splitByFile(fetched.text, patch.depth);
		const unshipped = pieces.flatMap((p) => {
			const why = p.path === undefined ? undefined : unmountedWhy(p.path);
			return p.path === undefined || why === undefined ? [] : [{ path: p.path, why }];
		});
		const keep = pieces
			.filter((p) => !unshipped.some((u) => u.path === p.path))
			.map((p) => p.text)
			.join('');
		if (unshipped.length > 0) {
			const list = unshipped.map((u) => `${u.path} (${u.why})`).join(', ');
			outcome.notNeeded ??= [];
			outcome.notNeeded.push({
				description: patch.description,
				reason: `not needed: ${list}`,
				whole: keep === ''
			});
		}
		if (keep === '' && unshipped.length > 0) continue;
		const got = applyPatch(working, keep, patch.depth);
		if (!got.ok) {
			let reason = got.reason;
			if (got.file !== undefined && reason.endsWith('is not in the package')) {
				const dropped = unpacked.skipped.find((s) => s.path === got.file);
				const held = unpacked.files.some((f) => f.path === `${prefix}${got.file}`);
				const why = dropped
					? `is not kept in the mount: ${dropped.why}`
					: held
						? 'is not UTF-8 text'
						: 'is not in the package';
				reason = `${got.file} ${why}`;
			}
			outcome.failed.push({ description: patch.description, reason });
			continue;
		}
		working = got.files;
		outcome.applied.push(patch.sha256);
	}
	const byPath = new Map(unpacked.files.map((f) => [f.path, f] as const));
	for (const rel of new Set([...original.keys(), ...working.keys()])) {
		const text = working.get(rel);
		if (text === original.get(rel)) continue;
		const path = `${prefix}${rel}`;
		if (text === undefined) byPath.delete(path);
		else byPath.set(path, { path, bytes: new TextEncoder().encode(text) });
	}
	unpacked.files = [...byPath.values()];
	unpacked.totalBytes = unpacked.files.reduce((n, f) => n + f.bytes.length, 0);
	return outcome;
}

/** the shipped version of a file under `core/`, or undefined when the release has none */
async function readCoreFile(path: string): Promise<string | undefined> {
	const res = await fetch(`${CORE_SOURCE}/${SHIPPED_CORE_VERSION}/core/${path}`, {
		headers: { 'user-agent': 'drupflare' },
		signal: AbortSignal.timeout(PATCH_TIMEOUT_MS)
	});
	if (res.status === 404) return undefined;
	if (!res.ok) throw new Error(`core/${path} fetch answered ${res.status}`);
	return res.text();
}

/**
 * Applies the lock's `drupal/core` patches and stores what they change over the packed core. The
 * row is owned like a package's, so a rollback puts the packed files back.
 */
async function patchCore(
	site: SitePhpDurableObject,
	id: string,
	seq: number,
	entry: LockEntry,
	requested: readonly LockPatch[]
): Promise<number> {
	let reads = 0;
	const read = (path: string) => {
		reads++;
		return readCoreFile(path);
	};
	const outcome: PatchOutcome = { applied: [], failed: [], skipped: [] };
	let working = new Map<string, string>();
	const changed = new Set<string>();
	for (const patch of requested) {
		const fetched = await fetchPatch(patch);
		const got = fetched.ok
			? await applyCorePatch(working, fetched.text, patch.depth, read).catch(
					(e: unknown) => ({ ok: false as const, reason: errorMessage(e) })
				)
			: fetched;
		if (!got.ok) {
			outcome.failed.push({ description: patch.description, reason: got.reason });
			continue;
		}
		working = got.files;
		for (const path of got.changed) changed.add(path);
		if (got.notNeeded.length > 0) {
			const reason = `not needed: ${got.notNeeded.join(', ')} (test files the pack does not carry)`;
			outcome.notNeeded ??= [];
			const whole = got.changed.length === 0 && got.unserved.length === 0;
			outcome.notNeeded.push({ description: patch.description, reason, whole });
		}
		if (got.unserved.length > 0) {
			const why = `${got.unserved.join(', ')} ${got.unserved.length === 1 ? 'is' : 'are'} static, served from the deployment's assets, which do not carry this change`;
			const reason =
				got.changed.length > 0 ? `partly applied: ${why}` : `not applied: ${why}`;
			outcome.failed.push({ description: patch.description, reason });
			continue;
		}
		if (got.changed.length > 0) outcome.applied.push(patch.sha256);
	}
	const put = [...changed].map((path) => ({
		path: `core/${path}`,
		source: packRewrite(path, working.get(path) as string),
		version: SHIPPED_CORE_VERSION
	}));
	site.storage.transactionSync(() => {
		changeModuleFiles(site, entry.name, { clear: true, put, installedAt: site.nowMs() });
		note(site, id, seq, entry, 'skipped', '', 0, JSON.stringify(outcome));
		site.sql.exec(
			`UPDATE cfw_lock_package SET state = ?, detail = ?, files = ?, owned = ?
         WHERE session = ? AND seq = ?`,
			put.length > 0 ? 'installed' : 'skipped',
			`drupal core ships in the pack at ${SHIPPED_CORE_VERSION}; ${put.length} files patched`,
			put.length,
			put.length > 0 ? 1 : 0,
			id,
			seq
		);
		// the container was built from the unpatched files
		if (put.length > 0) {
			site.sql.exec('UPDATE cfw_lock_session SET extensions = 1 WHERE id = ?', id);
		}
		site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + put.length;
	});
	return reads;
}

/** fetches, verifies and stores one package; the session row and ledger move with the files */
async function fetchOne(
	site: SitePhpDurableObject,
	id: string,
	seq: number,
	entry: LockEntry,
	requested: readonly LockPatch[]
): Promise<{ ok: true } | { ok: false; error: string }> {
	const dist = distOf(entry.raw, entry.name);
	if (dist === undefined)
		return { ok: false, error: `${entry.name} has no downloadable archive` };
	const archive = await fetch(dist.url, { headers: { 'user-agent': 'drupflare' } });
	if (!archive.ok) return { ok: false, error: `archive ${archive.status} from ${dist.url}` };
	const bytes = new Uint8Array(await archive.arrayBuffer());
	const checked = await checkArchiveDigest(dist, bytes);
	if (!checked.ok) return { ok: false, error: checked.error };
	let label = checked.verified ? (checked.digest ?? 'verified') : 'unverified';
	const reference = String(
		((entry.raw['dist'] ?? {}) as { reference?: unknown }).reference ?? ''
	).toLowerCase();
	if (!checked.verified && /^[0-9a-f]{40}$/.test(reference)) {
		const recorded = zipComment(bytes)?.trim().toLowerCase();
		if (recorded !== undefined && /^[0-9a-f]{40}$/.test(recorded)) {
			if (recorded !== reference) {
				return {
					ok: false,
					error: `${entry.name} archive is commit ${recorded} and the lock names ${reference}, so it is not installed`
				};
			}
			label = `commit:${reference}`;
		}
	}
	let unpacked: UnpackResult;
	try {
		unpacked = unpackArchive(dist.type, bytes, dist.mount);
	} catch (e) {
		return { ok: false, error: `${entry.name} ${errorMessage(e)}` };
	}
	const patched =
		requested.length > 0 ? await applyPatches(unpacked, dist.mount, requested) : undefined;
	if (patched !== undefined && patched.applied.length > 0) {
		label = `${label}; patched ${patched.applied.length}`;
	}
	const autoload = (entry.raw['autoload'] ?? {}) as PackageAutoload['autoload'];
	site.storage.transactionSync(() => {
		const prior = new Map<
			string,
			{ path: string; package: string; version: string; source: string }
		>();
		const held = site.sql
			.exec<{ path: string; package: string; version: string; source: string }>(
				'SELECT path, package, version, source FROM cfw_module_file WHERE package = ?',
				entry.name
			)
			.toArray();
		for (const row of held) {
			prior.set(String(row.path), {
				...row,
				source: fullSource(site.sql, String(row.source))
			});
		}
		for (const file of unpacked.files) {
			const row = firstRow(
				site.sql.exec<{ path: string; package: string; version: string; source: string }>(
					'SELECT path, package, version, source FROM cfw_module_file WHERE path = ?',
					file.path
				)
			);
			if (row !== undefined) {
				prior.set(String(row.path), {
					...row,
					source: fullSource(site.sql, String(row.source))
				});
			}
		}
		const trusted = new Set(
			trustedEntries(
				site,
				[...prior.values()].map((r) => [String(r.path), String(r.source)] as const)
			).map(([path]) => path)
		);
		for (const row of prior.values()) {
			if (!trusted.has(String(row.path))) continue;
			site.sql.exec(
				`INSERT OR IGNORE INTO cfw_lock_undo (session, path, package, version, source)
           VALUES (?, ?, ?, ?, ?)`,
				id,
				row.path,
				row.package,
				row.version,
				splitSource(site.sql, row.source)
			);
		}
		const priorAutoload = firstRow(
			site.sql.exec<{
				package: string;
				version: string;
				mount: string;
				autoload: string;
				classmap: string;
			}>(
				'SELECT package, version, mount, autoload, classmap FROM cfw_package_autoload WHERE package = ?',
				entry.name
			)
		);
		storePackageFiles(site, entry.name, dist, autoload, unpacked, false);
		const oversized = unpacked.skipped
			.filter((s) => s.why.endsWith('exceeds the record cap'))
			.slice(0, SKIPPED_FILES_PER_PACKAGE);
		for (const file of oversized) {
			site.sql.exec(
				'INSERT OR REPLACE INTO cfw_lock_skipped (session, seq, path, why) VALUES (?, ?, ?, ?)',
				id,
				seq,
				`${dist.mount}/${file.path}`,
				file.why
			);
		}
		site.sql.exec(
			`INSERT OR REPLACE INTO cfw_lock_package
           (session, seq, package, version, digest, state, detail, files, owned, prior_autoload, patches)
         VALUES (?, ?, ?, ?, ?, 'installed', ?, ?, 1, ?, ?)`,
			id,
			seq,
			entry.name,
			entry.version,
			entry.digest,
			label,
			unpacked.files.length,
			priorAutoload === undefined ? null : JSON.stringify(priorAutoload),
			patched === undefined ? '' : JSON.stringify(patched)
		);
		// the session's one drop (finish, or a rollback) follows an enabled extension only
		const touched = extensionOfPath(dist.mount);
		if (touched !== undefined && containerAffectedBy(enabledExtensions(site.sql), [touched])) {
			site.sql.exec('UPDATE cfw_lock_session SET extensions = 1 WHERE id = ?', id);
		}
		site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + prior.size + 2 + oversized.length;
	});
	return { ok: true };
}

function note(
	site: SitePhpDurableObject,
	id: string,
	seq: number,
	entry: LockEntry,
	state: 'skipped' | 'reused' | 'failed',
	detail: string,
	files = 0,
	patches = ''
): void {
	site.sql.exec(
		`INSERT OR REPLACE INTO cfw_lock_package
         (session, seq, package, version, digest, state, detail, files, owned, patches)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
		id,
		seq,
		entry.name,
		entry.version,
		entry.digest,
		state,
		detail,
		files,
		patches
	);
	site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + 1;
}

/** the patch outcome a package's skipped or failed row carries, when the lock named patches for it */
function unattempted(requested: readonly LockPatch[], reason: string): string {
	if (requested.length === 0) return '';
	const skipped = requested.map((p) => ({ description: p.description, reason }));
	return JSON.stringify({ applied: [], failed: [], skipped } satisfies PatchOutcome);
}

/**
 * A package this site already holds at the locked version and digest, by an earlier ledger row;
 * `digest` is the sha256 list the lock names for it, which the row's applied patches must match.
 */
function alreadyHeld(
	site: SitePhpDurableObject,
	entry: LockEntry,
	digest: string
): { files: number; patches: string } | undefined {
	const hits = site.sql
		.exec<{ files: number; patches: string }>(
			`SELECT files, patches FROM cfw_lock_package
         WHERE package = ? AND version = ? AND digest = ? AND state = 'installed' AND owned = 1`,
			entry.name,
			entry.version,
			entry.digest
		)
		.toArray();
	const hit = hits.find((h) => appliedDigest(String(h.patches)) === digest);
	if (hit === undefined) return undefined;
	const files = Number(hit.files);
	if (files === 0) return { files: 0, patches: String(hit.patches) };
	const rows = firstRow(
		site.sql.exec<{ n: number }>(
			'SELECT 1 AS n FROM cfw_module_file WHERE package = ? AND version = ? LIMIT 1',
			entry.name,
			entry.version
		)
	);
	return rows === undefined ? undefined : { files, patches: String(hit.patches) };
}

/** drops the compiled container once, after the last package, and records that it did */
function finish(site: SitePhpDurableObject, id: string): void {
	const session = readSession(site, id) as Session;
	if (session.cache !== null) return;
	const cache = session.extensions === 1 ? 'compiled container dropped' : 'nothing to drop';
	if (session.extensions === 1) site.dropCompiledContainer();
	site.php = undefined;
	site.sql.exec(
		"UPDATE cfw_lock_session SET state = 'done', cache = ?, updated_at = ? WHERE id = ?",
		cache,
		site.nowMs(),
		id
	);
}

/** installs one window of a lock and answers with the session's state */
export async function installLockPost(
	site: SitePhpDurableObject,
	request: Request
): Promise<Response> {
	let body: unknown;
	try {
		const raw = await readBounded(request, bodyLimitFor(request, site.env));
		body = JSON.parse(new TextDecoder().decode(raw));
	} catch (e) {
		if (e instanceof BodyLimitExceeded) return jsonError(e.message, 413);
		return jsonError('the body is not JSON', 400);
	}
	const lock = readLock(body, SHIPPED);
	if (!lock.ok) return jsonError(lock.error, lock.status, lock.extra);
	site.ensureServeTables();
	ensureTables(site);
	const id = await sessionId(lock.packages, lock.patches);
	let session = readSession(site, id);
	if (session !== undefined && session.state === 'rolled-back') {
		site.sql.exec('DELETE FROM cfw_lock_session WHERE id = ?', id);
		session = undefined;
	}
	if (session === undefined) {
		const now = site.nowMs();
		site.sql.exec(
			`INSERT INTO cfw_lock_session (id, profile, total, state, cursor, created_at, updated_at)
         VALUES (?, ?, ?, 'open', 0, ?, ?)`,
			id,
			lock.profile,
			lock.packages.length,
			now,
			now
		);
		session = readSession(site, id) as Session;
	}
	if (lock.cursor > session.cursor) {
		return jsonError(
			`cursor ${lock.cursor} is ahead of the session, which is at ${session.cursor}`,
			409,
			{
				session: id,
				cursor: session.cursor
			}
		);
	}
	// code resolved for another core needs anachron on the site before anything enables it
	const otherCore =
		(lock.core !== '' && majorMinor(lock.core) !== majorMinor(SHIPPED_CORE_VERSION)) ||
		lock.packages.some((p) => !admitsCore(p.raw));
	if (otherCore) await ensureAnachron(site, /^v?7\./.test(lock.core));
	const end = Math.min(lock.cursor + INSTALL_BATCH, lock.packages.length);
	const held = new Map(ledgerRows(site, id).map((r) => [r.seq, r]));
	const lockView: LockView | undefined =
		lock.patches === undefined
			? undefined
			: { names: new Set(lock.packages.map((p) => p.name)), patches: lock.patches };
	let reached = end;
	let broke = false;
	// a window stops before the platform's subrequest cap, one fetch for the archive and one per patch
	let fetches = 0;
	for (let seq = lock.cursor; seq < end; seq++) {
		const entry = lock.packages[seq] as LockEntry;
		const prior = held.get(seq);
		if (prior !== undefined && prior.state !== 'failed') continue;
		const requested = lock.patches?.[entry.name] ?? [];
		const skip = skipReason(entry, SHIPPED);
		if (entry.name === 'drupal/core' && requested.length > 0) {
			// its file reads are not known up front, so it starts in the first half of a window
			if (fetches > WINDOW_FETCH_CAP / 2) {
				reached = seq;
				break;
			}
			fetches += requested.length + (await patchCore(site, id, seq, entry, requested));
			continue;
		}
		if (skip !== undefined) {
			const why = entry.name.startsWith('drupal/core')
				? 'drupal/core ships in the pack'
				: skip;
			note(site, id, seq, entry, 'skipped', skip, 0, unattempted(requested, why));
			continue;
		}
		const want = requested.map((p) => p.sha256).join(',');
		const reuse = alreadyHeld(site, entry, want);
		if (reuse !== undefined) {
			note(
				site,
				id,
				seq,
				entry,
				'reused',
				'already installed at the locked version',
				reuse.files,
				reuse.patches
			);
			continue;
		}
		const cost = 1 + requested.length;
		if (fetches + cost > WINDOW_FETCH_CAP) {
			reached = seq;
			break;
		}
		fetches += cost;
		let outcome: { ok: true } | { ok: false; error: string };
		try {
			outcome = await fetchOne(site, id, seq, entry, requested);
		} catch (e) {
			outcome = { ok: false, error: errorMessage(e) };
		}
		if (!outcome.ok) {
			note(
				site,
				id,
				seq,
				entry,
				'failed',
				outcome.error,
				0,
				unattempted(requested, 'the package failed to fetch')
			);
			site.sql.exec("UPDATE cfw_lock_session SET state = 'failed' WHERE id = ?", id);
			broke = true;
			reached = seq;
			break;
		}
	}
	site.php = undefined;
	const next = Math.max(session.cursor, reached);
	site.sql.exec(
		`UPDATE cfw_lock_session SET cursor = ?, updated_at = ?${broke ? '' : ", state = CASE WHEN state = 'done' THEN state ELSE 'open' END"}
       WHERE id = ?`,
		next,
		site.nowMs(),
		id
	);
	if (!broke && next >= lock.packages.length) finish(site, id);
	return report(site, id, reached, lockView);
}

/** removes what a session wrote and puts back the rows it replaced */
export function installLockRollback(site: SitePhpDurableObject, id: string): Response {
	site.ensureServeTables();
	ensureTables(site);
	const session = readSession(site, id);
	if (session === undefined) return jsonError('no such session', 404, { session: id });
	if (session.state === 'rolled-back') {
		return jsonError('the session was already rolled back', 404, {
			session: id,
			rolledBack: true
		});
	}
	const rows = ledgerRows(site, id);
	const owned = rows.filter((r) => r.owned === 1);
	const leftInPlace = rows
		.filter((r) => r.state === 'reused')
		.map((r) => ({ name: r.package, version: r.version, files: r.files }));
	const undo = site.sql
		.exec<{ path: string; package: string; version: string; source: string }>(
			'SELECT path, package, version, source FROM cfw_lock_undo WHERE session = ?',
			id
		)
		.toArray();
	const now = site.nowMs();
	site.storage.transactionSync(() => {
		for (const row of owned.reverse()) {
			changeModuleFiles(site, row.package, { clear: true, installedAt: now });
			site.sql.exec('DELETE FROM cfw_package_autoload WHERE package = ?', row.package);
			if (row.prior_autoload !== null) {
				const a = JSON.parse(row.prior_autoload) as Record<string, string>;
				site.sql.exec(
					`INSERT INTO cfw_package_autoload (package, version, mount, autoload, classmap)
             VALUES (?, ?, ?, ?, ?)`,
					a['package'],
					a['version'],
					a['mount'],
					a['autoload'],
					a['classmap']
				);
			}
		}
		const byOwner = new Map<string, { path: string; version: string; source: string }[]>();
		for (const row of undo) {
			const list = byOwner.get(String(row.package)) ?? [];
			list.push({
				path: String(row.path),
				version: String(row.version),
				source: fullSource(site.sql, String(row.source))
			});
			byOwner.set(String(row.package), list);
		}
		for (const [owner, put] of byOwner)
			changeModuleFiles(site, owner, { put, installedAt: now });
		site.sql.exec('DELETE FROM cfw_lock_package WHERE session = ?', id);
		const freed = markerKeys(site.sql, 'cfw_lock_undo', 'session = ?', id);
		site.sql.exec('DELETE FROM cfw_lock_undo WHERE session = ?', id);
		releaseParts(site.sql, freed);
		site.sql.exec('DELETE FROM cfw_lock_skipped WHERE session = ?', id);
		site.sql.exec(
			"UPDATE cfw_lock_session SET state = 'rolled-back', cursor = 0, cache = NULL, updated_at = ? WHERE id = ?",
			now,
			id
		);
		site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + owned.length + undo.length + 3;
	});
	if (session.extensions === 1) site.dropCompiledContainer();
	site.php = undefined;
	return Response.json({
		ok: true,
		session: id,
		rolledBack: true,
		removed: owned.length,
		restored: undo.length,
		leftInPlace
	});
}
