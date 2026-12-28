import { sha256 } from '@noble/hashes/sha2.js';
import { fetchGuarded, outboundGuardEnabled, refuseOutbound } from '../ops/outbound-guard';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { bytesToHex } from '../util/hex';
import { anachronPolyfills, needsAnachron, rewritePackage } from './anachron';
import {
	beginStaging,
	commitStaged,
	discardStaged,
	overlayKey,
	readOverlay,
	retireDelivery,
	rollbackDelivery,
	stageAnachron,
	type StagedDelivery,
	stagedFiles,
	stageFile,
	type WpReceipt
} from './overlay';
import {
	type PinnedPackage,
	readHeader,
	type Registry,
	resolvePinned,
	type WpKind
} from './registry';
import { type ZipFile, ZipRefused, type ZipRule } from './zip';
import { DELIVERY_LIMITS, readZipStream } from './zip-stream';

/** what an operation answers: the receipt it left, or the reason nothing changed */
export type PackageOutcome =
	| { ok: true; receipt: WpReceipt; skipped: number }
	| { ok: true; unchanged: true; version: string }
	| { ok: false; error: string; rule?: ZipRule | 'digest' | 'header' | 'fetch' };

/** the seams a spec replaces */
export interface PackageDeps {
	fetcher?: typeof fetch;
	registry?: Registry;
}

const refuse = (
	error: string,
	rule?: Extract<PackageOutcome, { ok: false }>['rule']
): PackageOutcome => ({ ok: false, error, ...(rule === undefined ? {} : { rule }) });

const decoder = new TextDecoder();

/** the file that carries a package's header: the plugin file at the top of the folder, or style.css */
const isMainFile = (kind: WpKind, path: string): boolean =>
	kind === 'plugin' ? /^[^/]+\.php$/.test(path) : path === 'style.css';

/** the main file's header text, from the candidates the stream kept the head of */
function mainHeader(
	kind: WpKind,
	files: readonly { path: string; bytes: Uint8Array }[]
): { name: string; source: string } | undefined {
	const label = kind === 'plugin' ? 'Plugin Name' : 'Theme Name';
	for (const file of files.filter((f) => isMainFile(kind, f.path))) {
		const source = decoder.decode(file.bytes.subarray(0, 8192));
		if (readHeader(source, label) !== undefined) return { name: file.path, source };
	}
	return undefined;
}

/**
 * Checks what the stream left staged: the digest of the whole archive, then the package header.
 * Returns the refusal, or undefined when the package may be committed.
 */
function judge(
	slug: string,
	pinned: PinnedPackage,
	actual: string,
	heads: readonly ZipFile[]
): { error: string; rule: 'digest' | 'header' } | undefined {
	if (actual !== pinned.digest) {
		return {
			error: `${slug} ${pinned.version} does not match its pinned digest (expected ${pinned.digest}, got ${actual})`,
			rule: 'digest'
		};
	}
	const main = mainHeader(pinned.kind, heads);
	if (main === undefined) {
		return {
			error: `${slug} has no ${pinned.kind === 'plugin' ? 'plugin' : 'theme'} header`,
			rule: 'header'
		};
	}
	const declaredVersion = readHeader(main.source, 'Version');
	if (declaredVersion !== pinned.version) {
		return {
			error: `${main.name} says version ${declaredVersion ?? 'none'}, the pin is ${pinned.version}`,
			rule: 'header'
		};
	}
	const declaredPhp = readHeader(main.source, 'Requires PHP');
	if (declaredPhp !== undefined && declaredPhp !== pinned.php) {
		return {
			error: `${main.name} requires PHP ${declaredPhp}, the pin says ${pinned.php}`,
			rule: 'header'
		};
	}
	return undefined;
}

/** the archive's bytes in order; each chunk passes through the digest as it is read */
async function* archiveChunks(
	body: ReadableStream<Uint8Array>,
	hash: { update(data: Uint8Array): unknown }
): AsyncGenerator<Uint8Array> {
	const reader = body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			hash.update(value);
			yield value;
		}
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

/**
 * Downloads, verifies, hardens and stores one pinned package, then makes it the version the tree
 * mounts on the next boot.
 *
 * The archive is read as it arrives, so its size is not held in memory. Each file is staged as its
 * row when it is whole, under a generation the manifest does not name yet. The digest and the
 * header are checked after the last byte; a refusal at any point discards the staged rows, and the
 * version mounted before the call stays mounted. The commit is one transaction. The archive is
 * fetched through the outbound guard (redirects included) and its SHA-256 must equal the registry's
 * pin; nothing the caller passes can waive either.
 */
export async function deliverPackage(
	site: SitePhpDurableObject,
	slug: string,
	version: string | undefined,
	deps: PackageDeps = {}
): Promise<PackageOutcome> {
	const pinned = resolvePinned(slug, version, deps.registry);
	if ('error' in pinned) return refuse(pinned.error);
	const held = readOverlay(site).packages[overlayKey(pinned.kind, slug)]?.active;
	if (held?.version === pinned.version && held.digest === pinned.digest) {
		return { ok: true, unchanged: true, version: held.version };
	}

	let body: ReadableStream<Uint8Array>;
	try {
		const guard = outboundGuardEnabled(site.env) ? refuseOutbound : () => undefined;
		const refusal = guard(pinned.url);
		if (refusal !== undefined) return refuse(refusal.reason, 'fetch');
		const res = await fetchGuarded(
			deps.fetcher ?? site.parkFetchDep ?? fetch,
			pinned.url,
			{ headers: { 'user-agent': 'drupflare' } },
			guard
		);
		if (!res.ok) return refuse(`${pinned.url} answered ${res.status}`, 'fetch');
		if (res.body === null) return refuse(`${pinned.url} sent no body`, 'fetch');
		body = res.body;
	} catch (e) {
		return refuse(`download failed: ${errorMessage(e)}`, 'fetch');
	}

	let staged: StagedDelivery;
	try {
		staged = beginStaging(site, pinned.kind, slug);
	} catch (e) {
		return refuse(errorMessage(e));
	}
	const hash = sha256.create();
	const heads: ZipFile[] = [];
	let storeFailure: unknown;
	let skipped: number;
	try {
		const pkg = await readZipStream(
			archiveChunks(body, hash),
			slug,
			(file) => {
				if (isMainFile(pinned.kind, file.path) || file.path === 'readme.txt') {
					heads.push({ path: file.path, bytes: file.bytes.slice(0, 8192) });
				}
				try {
					stageFile(site, staged, file);
				} catch (e) {
					storeFailure = e;
					throw e;
				}
			},
			DELIVERY_LIMITS
		);
		skipped = pkg.skipped.length;
	} catch (e) {
		discardStaged(site, staged);
		if (storeFailure !== undefined) {
			return refuse(`the store refused the package: ${errorMessage(storeFailure)}`);
		}
		if (e instanceof ZipRefused) return refuse(e.message, e.rule);
		return refuse(`download failed: ${errorMessage(e)}`, 'fetch');
	}

	const actual = `sha256:${bytesToHex(hash.digest().buffer as ArrayBuffer)}`;
	const problem = judge(slug, pinned, actual, heads);
	if (problem !== undefined) {
		discardStaged(site, staged);
		return refuse(problem.error, problem.rule);
	}

	let detail: string | undefined;
	if (needsAnachron(heads.map((head) => decoder.decode(head.bytes)))) {
		try {
			const runtime = await anachronPolyfills(site.env.ASSETS);
			const { changed, refused } = rewritePackage(stagedFiles(site, staged));
			stageAnachron(site, staged, runtime.version, runtime.polyfills, changed);
			detail = `anachron ${runtime.version}: ${changed.size} files rewritten, ${refused} uses left as written`;
		} catch (e) {
			discardStaged(site, staged);
			return refuse(`anachron could not rewrite the package: ${errorMessage(e)}`);
		}
	}

	let receipt: WpReceipt;
	try {
		receipt = site.storage.transactionSync(() =>
			commitStaged(site, staged, {
				version: pinned.version,
				digest: pinned.digest,
				now: site.nowMs(),
				detail
			})
		);
	} catch (e) {
		discardStaged(site, staged);
		return refuse(`the store refused the package: ${errorMessage(e)}`);
	}
	afterChange(site);
	return { ok: true, receipt, skipped };
}

/** a changed tree needs a fresh interpreter and no page rendered from the old code */
function afterChange(site: SitePhpDurableObject): void {
	site.php = undefined;
	site.bumpGeneration('wordpress-package');
}

/** the kind a delivered slug has, or undefined when the host never delivered it */
function deliveredKind(site: SitePhpDurableObject, slug: string): WpKind | undefined {
	const packages = readOverlay(site).packages;
	for (const kind of ['plugin', 'theme'] as const) {
		if (packages[overlayKey(kind, slug)] !== undefined) return kind;
	}
	return undefined;
}

/** whether WordPress has the package switched on, read from its options table */
export function wordpressHolds(site: SitePhpDurableObject, kind: WpKind, slug: string): boolean {
	try {
		const names = kind === 'plugin' ? ['active_plugins'] : ['stylesheet', 'template'];
		const rows = site.sql
			.exec<{ option_value: string }>(
				`SELECT option_value FROM wp_options WHERE option_name IN (${names.map(() => '?').join(',')})`,
				...names
			)
			.toArray();
		return rows.some((row) =>
			kind === 'plugin'
				? String(row.option_value).includes(`"${slug}/`)
				: String(row.option_value) === slug
		);
	} catch (e) {
		// a site WordPress has not installed on holds nothing
		if (/no such table/i.test(errorMessage(e))) return false;
		throw e;
	}
}

/** puts the earlier version back, or the deleted one; a second call undoes the first */
export function rollbackPackage(site: SitePhpDurableObject, slug: string): PackageOutcome {
	const kind = deliveredKind(site, slug);
	if (kind === undefined) return refuse(`${slug} was not delivered by the host`);
	const out = rollbackDelivery(site, kind, slug, site.nowMs());
	if ('error' in out) return refuse(out.error);
	afterChange(site);
	return { ok: true, receipt: out, skipped: 0 };
}

/**
 * Takes a delivered package out of the tree and keeps it as the previous version.
 *
 * Refused while WordPress has it switched on, since the next request would fatal on a missing
 * file; deactivate it in the dashboard first. The package's own uninstall hook is not run: it is
 * code the package chooses, with write access to every WordPress table, and WordPress itself only
 * runs it when it deletes the files, which this site never lets it do. The receipt says so, and the
 * data the package keeps in WordPress tables stays where a rollback can use it.
 */
export function deletePackage(site: SitePhpDurableObject, slug: string): PackageOutcome {
	const kind = deliveredKind(site, slug);
	if (kind === undefined) return refuse(`${slug} was not delivered by the host`);
	if (wordpressHolds(site, kind, slug)) {
		return refuse(`${slug} is active in WordPress; deactivate it first`);
	}
	const out = retireDelivery(
		site,
		kind,
		slug,
		site.nowMs(),
		'uninstall hook not run: the host removes files and leaves the package data in place'
	);
	if ('error' in out) return refuse(out.error);
	afterChange(site);
	return { ok: true, receipt: out, skipped: 0 };
}
