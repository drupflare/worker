import { type LazyFS, mkdirp } from '@drupflare/cartridge/fs';
import { withMask } from '@drupflare/cartridge/mask';
import type { LazyInstalledNode } from '../do/lazy-mount';
import { trustsModuleFiles } from '../do/replica/role';
import type { SiteBinary } from '../do/types';
import {
	digestBytes,
	emptyIntegrityStats,
	noteRefusal,
	readPackageRecords,
	recordMatches,
	writePackageRecords
} from '../ops/module/integrity';
import { OWNER_HASH_KEY } from '../ops/site/secrets';
import type { SitePhpDurableObject } from '../site-do';
import { firstRow } from '../util/sql';
import { ANACHRON_POLYFILLS } from './anachron';
import { contentFolder, type WpKind } from './registry';
import type { ZipFile } from './zip';

/** `cfw_meta` key holding the manifest of delivered packages */
export const OVERLAY_KEY = 'wp_overlay';

/** one stored version of a package: its rows share `gen`, and its files are listed by size */
export interface WpGeneration {
	gen: number;
	version: string;
	/** the digest of the archive it came from */
	digest: string;
	at: number;
	files: [path: string, bytes: number][];
	anachron?: WpAnachron;
}

/** a generation that runs through anachron: `derived` files are served from rewritten rows */
export interface WpAnachron {
	version: string;
	/** the size of the polyfills, stored in the generation's `/polyfills.php` row */
	polyfills: number;
	derived: string[];
}

/** the row of a rewritten file; a zip name cannot start with a slash, so it cannot collide */
const derivedRow = (path: string): string => `/derived/${path}`;
const POLYFILLS_ROW = '/polyfills.php';

/** what a package holds: the version the tree mounts, and the one a rollback restores */
export interface WpPackageState {
	active?: WpGeneration;
	previous?: WpGeneration;
	/** the generation number the next delivery takes */
	next: number;
}

/** every package the host delivered, by `kind:slug` */
export interface WpOverlayManifest {
	v: 1;
	packages: Record<string, WpPackageState>;
}

/** the operations that leave a receipt */
export type WpOp = 'install' | 'update' | 'rollback' | 'delete';

/** the record an operation leaves: what changed, from which digest, to which */
export interface WpReceipt {
	id: number;
	at: number;
	op: WpOp;
	kind: WpKind;
	slug: string;
	fromVersion: string | null;
	fromDigest: string | null;
	toVersion: string | null;
	toDigest: string | null;
	files: number;
	detail: string;
}

/** the manifest key of a package */
export const overlayKey = (kind: WpKind, slug: string): string => `${kind}:${slug}`;

const recordName = (kind: WpKind, slug: string): string => `wp:${overlayKey(kind, slug)}`;

/** a copy of the bytes as the ArrayBuffer a Durable Object binds */
function buffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** the manifest, empty when nothing was ever delivered */
export function readOverlay(site: SitePhpDurableObject): WpOverlayManifest {
	const raw = site.metaRowGet(OVERLAY_KEY);
	if (raw === null) return { v: 1, packages: {} };
	try {
		const parsed = JSON.parse(raw) as WpOverlayManifest;
		if (parsed.v === 1 && parsed.packages !== undefined) return parsed;
	} catch {
		// a manifest that does not parse delivers nothing, which is the safe reading
	}
	return { v: 1, packages: {} };
}

function ensureTables(site: SitePhpDurableObject): void {
	site.sql.exec(
		`CREATE TABLE IF NOT EXISTS cfw_wp_file (
        kind TEXT NOT NULL,
        slug TEXT NOT NULL,
        gen INTEGER NOT NULL,
        path TEXT NOT NULL,
        bytes BLOB NOT NULL,
        PRIMARY KEY (kind, slug, gen, path)
      ) WITHOUT ROWID`
	);
	site.sql.exec(
		`CREATE TABLE IF NOT EXISTS cfw_wp_receipt (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        op TEXT NOT NULL,
        kind TEXT NOT NULL,
        slug TEXT NOT NULL,
        from_version TEXT,
        from_digest TEXT,
        to_version TEXT,
        to_digest TEXT,
        files INTEGER NOT NULL,
        detail TEXT NOT NULL
      )`
	);
}

function writeReceipt(site: SitePhpDurableObject, r: Omit<WpReceipt, 'id'>): WpReceipt {
	site.sql.exec(
		`INSERT INTO cfw_wp_receipt
       (at, op, kind, slug, from_version, from_digest, to_version, to_digest, files, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.at,
		r.op,
		r.kind,
		r.slug,
		r.fromVersion,
		r.fromDigest,
		r.toVersion,
		r.toDigest,
		r.files,
		r.detail
	);
	const id = firstRow(site.sql.exec<{ id: number }>('SELECT last_insert_rowid() AS id'));
	return { id: Number(id?.id ?? 0), ...r };
}

/** the receipts, newest first; empty before the first operation */
export function readReceipts(site: SitePhpDurableObject, limit = 50): WpReceipt[] {
	try {
		return site.sql
			.exec<Record<string, SqlStorageValue>>(
				`SELECT id, at, op, kind, slug, from_version, from_digest, to_version, to_digest, files, detail
         FROM cfw_wp_receipt ORDER BY id DESC LIMIT ?`,
				limit
			)
			.toArray()
			.map((row) => ({
				id: Number(row.id),
				at: Number(row.at),
				op: String(row.op) as WpOp,
				kind: String(row.kind) as WpKind,
				slug: String(row.slug),
				fromVersion: row.from_version === null ? null : String(row.from_version),
				fromDigest: row.from_digest === null ? null : String(row.from_digest),
				toVersion: row.to_version === null ? null : String(row.to_version),
				toDigest: row.to_digest === null ? null : String(row.to_digest),
				files: Number(row.files),
				detail: String(row.detail)
			}));
	} catch (e) {
		if (/no such table/i.test(String((e as Error).message))) return [];
		throw e;
	}
}

/** the sealed records of one package, rewritten to hold exactly the given generations */
function sealGenerations(
	site: SitePhpDurableObject,
	kind: WpKind,
	slug: string,
	held: readonly WpGeneration[],
	added?: { gen: number; digests: readonly [path: string, digest: string][] }
): void {
	const store = site.secretStore().sealed;
	const keep = new Set(held.map((g) => `${g.gen}/`));
	const records = new Map<string, string>();
	for (const [path, hash] of readPackageRecords(store, recordName(kind, slug))) {
		if (keep.has(`${path.split('/')[0]}/`)) records.set(path, hash);
	}
	for (const [path, digest] of added?.digests ?? []) {
		records.set(`${added?.gen}/${path}`, digest);
	}
	writePackageRecords(store, recordName(kind, slug), records);
}

/** the generations a state still holds, newest first */
const heldGenerations = (state: WpPackageState): WpGeneration[] =>
	[state.active, state.previous].filter((g): g is WpGeneration => g !== undefined);

/** a generation whose rows are written while the manifest does not name it yet */
export interface StagedDelivery {
	kind: WpKind;
	slug: string;
	gen: number;
	files: [path: string, bytes: number, digest: string][];
	anachron?: WpAnachron & { digest: string };
}

/** packages with a delivery between staging and commit in this object; a second one is refused */
const staging = new Set<string>();

/**
 * Opens the generation the next delivery writes to. Rows of that generation left by a crashed
 * attempt are removed here. Nothing reads them, since the manifest does not name the generation.
 */
export function beginStaging(
	site: SitePhpDurableObject,
	kind: WpKind,
	slug: string
): StagedDelivery {
	const key = overlayKey(kind, slug);
	if (staging.has(key)) throw new Error(`${key} is already being delivered`);
	ensureTables(site);
	const gen = readOverlay(site).packages[key]?.next ?? 1;
	site.sql.exec(
		'DELETE FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ?',
		kind,
		slug,
		gen
	);
	staging.add(key);
	return { kind, slug, gen, files: [] };
}

/** writes one verified file under a staged generation and keeps its digest for the sealed record */
export function stageFile(site: SitePhpDurableObject, staged: StagedDelivery, file: ZipFile): void {
	site.sql.exec(
		'INSERT INTO cfw_wp_file (kind, slug, gen, path, bytes) VALUES (?, ?, ?, ?, ?)',
		staged.kind,
		staged.slug,
		staged.gen,
		file.path,
		buffer(file.bytes)
	);
	staged.files.push([file.path, file.bytes.length, digestBytes(file.bytes)]);
}

/** the uploaded files of a staged generation, by path */
export function stagedFiles(
	site: SitePhpDurableObject,
	staged: StagedDelivery
): Map<string, Uint8Array> {
	const rows = site.sql
		.exec<{ path: string; bytes: ArrayBuffer }>(
			'SELECT path, bytes FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ?',
			staged.kind,
			staged.slug,
			staged.gen
		)
		.toArray();
	return new Map(rows.map((row) => [row.path, new Uint8Array(row.bytes)]));
}

/** stores anachron's polyfills and the rewritten copy of each changed file beside the uploads */
export function stageAnachron(
	site: SitePhpDurableObject,
	staged: StagedDelivery,
	version: string,
	polyfills: Uint8Array,
	changed: ReadonlyMap<string, Uint8Array>
): void {
	const put = (path: string, bytes: Uint8Array) =>
		site.sql.exec(
			'INSERT INTO cfw_wp_file (kind, slug, gen, path, bytes) VALUES (?, ?, ?, ?, ?)',
			staged.kind,
			staged.slug,
			staged.gen,
			path,
			buffer(bytes)
		);
	put(POLYFILLS_ROW, polyfills);
	for (const [path, bytes] of changed) put(derivedRow(path), bytes);
	// the sizes and records are of what is served, so a rewritten file takes its copy's
	staged.files = staged.files.map((file) => {
		const bytes = changed.get(file[0]);
		return bytes === undefined ? file : [file[0], bytes.length, digestBytes(bytes)];
	});
	staged.anachron = {
		version,
		polyfills: polyfills.length,
		derived: [...changed.keys()],
		digest: digestBytes(polyfills)
	};
}

/** removes a staged generation's rows and releases the package; a failed commit needs this too */
export function discardStaged(site: SitePhpDurableObject, staged: StagedDelivery): void {
	site.sql.exec(
		'DELETE FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ?',
		staged.kind,
		staged.slug,
		staged.gen
	);
	staging.delete(overlayKey(staged.kind, staged.slug));
}

/**
 * Makes a staged generation the active one: the manifest, the sealed records and the receipt. The
 * caller runs it inside one transaction, so a failure leaves the old version mounted. The generation
 * that was active becomes the previous one, and the one before that is dropped.
 */
export function commitStaged(
	site: SitePhpDurableObject,
	staged: StagedDelivery,
	d: { version: string; digest: string; now: number; detail?: string }
): WpReceipt {
	const key = overlayKey(staged.kind, staged.slug);
	const manifest = readOverlay(site);
	const state = manifest.packages[key] ?? { next: 1 };
	if (state.next !== staged.gen) throw new Error(`${key} changed while it was being delivered`);
	const live = heldGenerations(state).map((g) => g.gen);
	site.sql.exec(
		`DELETE FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen NOT IN (${['-1', String(staged.gen), ...live].join(',')})`,
		staged.kind,
		staged.slug
	);
	if (state.previous !== undefined) {
		site.sql.exec(
			'DELETE FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ?',
			staged.kind,
			staged.slug,
			state.previous.gen
		);
	}
	const fresh: WpGeneration = {
		gen: staged.gen,
		version: d.version,
		digest: d.digest,
		at: d.now,
		files: staged.files.map(([path, bytes]) => [path, bytes])
	};
	const digests: [path: string, digest: string][] = staged.files.map(([path, , digest]) => [
		path,
		digest
	]);
	if (staged.anachron !== undefined) {
		const { digest, ...held } = staged.anachron;
		fresh.anachron = held;
		digests.push([POLYFILLS_ROW, digest]);
	}
	const after: WpPackageState = { active: fresh, previous: state.active, next: staged.gen + 1 };
	sealGenerations(site, staged.kind, staged.slug, heldGenerations(after), {
		gen: staged.gen,
		digests
	});
	manifest.packages[key] = after;
	site.metaRowSet(OVERLAY_KEY, JSON.stringify(manifest));
	staging.delete(key);
	return writeReceipt(site, {
		at: d.now,
		op: state.active === undefined ? 'install' : 'update',
		kind: staged.kind,
		slug: staged.slug,
		fromVersion: state.active?.version ?? null,
		fromDigest: state.active?.digest ?? null,
		toVersion: d.version,
		toDigest: d.digest,
		files: staged.files.length,
		detail: d.detail ?? ''
	});
}

/**
 * Swaps the active and previous generations, which is one write. After a delete there is no active
 * generation, so a rollback brings the deleted version back. A second rollback undoes the first.
 */
export function rollbackDelivery(
	site: SitePhpDurableObject,
	kind: WpKind,
	slug: string,
	now: number
): WpReceipt | { error: string } {
	return site.storage.transactionSync(() => {
		const manifest = readOverlay(site);
		const key = overlayKey(kind, slug);
		const state = manifest.packages[key];
		if (state?.previous === undefined) {
			return { error: `${slug} has no earlier version to restore` };
		}
		const after: WpPackageState = {
			active: state.previous,
			previous: state.active,
			next: state.next
		};
		manifest.packages[key] = after;
		site.metaRowSet(OVERLAY_KEY, JSON.stringify(manifest));
		return writeReceipt(site, {
			at: now,
			op: 'rollback',
			kind,
			slug,
			fromVersion: state.active?.version ?? null,
			fromDigest: state.active?.digest ?? null,
			toVersion: state.previous.version,
			toDigest: state.previous.digest,
			files: state.previous.files.length,
			detail: ''
		});
	});
}

/**
 * Takes the active generation out of the tree and keeps it as the previous one, so a rollback
 * restores it. Nothing is deleted: the data a plugin keeps in WordPress tables stays too.
 */
export function retireDelivery(
	site: SitePhpDurableObject,
	kind: WpKind,
	slug: string,
	now: number,
	detail: string
): WpReceipt | { error: string } {
	return site.storage.transactionSync(() => {
		const manifest = readOverlay(site);
		const key = overlayKey(kind, slug);
		const state = manifest.packages[key];
		if (state?.active === undefined) return { error: `${slug} was not delivered by the host` };
		if (state.previous !== undefined) {
			site.sql.exec(
				'DELETE FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ?',
				kind,
				slug,
				state.previous.gen
			);
		}
		const after: WpPackageState = { previous: state.active, next: state.next };
		sealGenerations(site, kind, slug, heldGenerations(after));
		manifest.packages[key] = after;
		site.metaRowSet(OVERLAY_KEY, JSON.stringify(manifest));
		return writeReceipt(site, {
			at: now,
			op: 'delete',
			kind,
			slug,
			fromVersion: state.active.version,
			fromDigest: state.active.digest,
			toVersion: null,
			toDigest: null,
			files: state.active.files.length,
			detail
		});
	});
}

/** removes a directory and everything under it from the interpreter's filesystem */
function removeTree(FS: LazyFS, path: string): void {
	const fs = FS as unknown as {
		readdir(p: string): string[];
		stat(p: string): { mode: number };
		unlink(p: string): void;
		rmdir(p: string): void;
	};
	let names: string[];
	try {
		names = fs.readdir(path);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === '.' || name === '..') continue;
		const child = `${path}/${name}`;
		if ((fs.stat(child).mode & 0o170000) === 0o040000) removeTree(FS, child);
		else fs.unlink(child);
	}
	fs.rmdir(path);
}

/**
 * Mounts every active delivered package over the base tree, each file read from its row on first
 * open. A package that shares its folder with one in the pack replaces it whole, so a file the new
 * version dropped is gone too.
 *
 * Only the manifest is read at boot: one row, however many files. On a claimed site each file is
 * hashed when first opened and compared with its sealed record, and one that does not match reads
 * as empty, which is the check `mountInstalledModules` makes for the Drupal tree. Nodes stay
 * resident for the request, since a WordPress interpreter serves one request.
 *
 * @returns the number of files mounted
 */
export function mountOverlay(
	site: SitePhpDurableObject,
	binary: SiteBinary,
	content: string
): number {
	const manifest = readOverlay(site);
	const active = Object.entries(manifest.packages).filter(([, s]) => s.active !== undefined);
	if (active.length === 0) return 0;
	const FS = binary.FS as unknown as LazyFS;
	const store = site.secretStore().sealed;
	const stats = (site.moduleIntegrity ??= emptyIntegrityStats());
	const claimed = (store.get(OWNER_HASH_KEY) ?? '') !== '';
	const enforcing = claimed && !trustsModuleFiles(site);
	const records = new Map<string, Map<string, string>>();
	// read through the current owner, since the instance that mounted may be evicted by first open
	const owner = site.phpOwner ?? { current: site };

	mkdirp(binary.FS, content);
	FS.writeFile(`${content}/.cfw-overlay-probe`, new Uint8Array(1));
	const probe = FS.lookupPath(`${content}/.cfw-overlay-probe`)
		.node as unknown as LazyInstalledNode;
	const base = probe.stream_ops;
	const nodeOps = probe.node_ops;
	FS.unlink(`${content}/.cfw-overlay-probe`);

	type Node = LazyInstalledNode & {
		cfwKind: WpKind;
		cfwSlug: string;
		cfwGen: number;
		/** the path the sealed record names, which the row of a rewritten file does not */
		cfwPath: string;
	};
	const load = (node: Node): void => {
		if (node.cfwLoaded) return;
		withMask(() => {
			const row = firstRow(
				owner.current.sql.exec<{ bytes: ArrayBuffer }>(
					'SELECT bytes FROM cfw_wp_file WHERE kind = ? AND slug = ? AND gen = ? AND path = ?',
					node.cfwKind,
					node.cfwSlug,
					node.cfwGen,
					node.cfwRow
				)
			);
			const bytes = row === undefined ? new Uint8Array(0) : new Uint8Array(row.bytes);
			let allowed = true;
			if (enforcing) {
				const name = recordName(node.cfwKind, node.cfwSlug);
				let held = records.get(name);
				if (held === undefined) records.set(name, (held = readPackageRecords(store, name)));
				stats.checked++;
				allowed = recordMatches(
					held.get(`${node.cfwGen}/${node.cfwPath}`),
					digestBytes(bytes)
				);
				if (!allowed) {
					noteRefusal(
						stats,
						`${name}/${node.cfwPath}`,
						held.has(`${node.cfwGen}/${node.cfwPath}`)
							? 'bytes differ from the record'
							: 'no record'
					);
				}
			}
			node.contents = allowed ? bytes : new Uint8Array(0);
			node.usedBytes = node.contents.length;
			node.cfwLoaded = true;
		});
	};
	const ops = {
		...base,
		llseek(stream: { node: Node }, ...rest: unknown[]) {
			load(stream.node);
			return (base.llseek as (...a: unknown[]) => number)(stream, ...rest);
		},
		read(stream: { node: Node }, ...rest: unknown[]) {
			load(stream.node);
			return (base.read as (...a: unknown[]) => number)(stream, ...rest);
		},
		mmap(stream: { node: Node }, ...rest: unknown[]) {
			load(stream.node);
			return (base.mmap as (...a: unknown[]) => unknown)(stream, ...rest);
		}
	};

	let mounted = 0;
	const add = (
		target: string,
		row: string,
		path: string,
		size: number,
		[kind, slug]: [WpKind, string],
		generation: WpGeneration
	) => {
		try {
			mkdirp(binary.FS, target.slice(0, target.lastIndexOf('/')));
			const node = FS.create(target, 0o100000 | 0o444) as unknown as Node;
			node.node_ops = nodeOps;
			node.stream_ops = ops;
			node.cfwRow = row;
			node.cfwPath = path;
			node.cfwKind = kind;
			node.cfwSlug = slug;
			node.cfwGen = generation.gen;
			node.cfwLoaded = false;
			node.usedBytes = size;
			node.contents = null;
			node.timestamp = generation.at;
			mounted++;
		} catch {
			// one unmountable file must not take the boot down; WordPress names what is missing
		}
	};
	let runtime: { id: [WpKind, string]; generation: WpGeneration } | undefined;
	for (const [key, state] of active) {
		const id = key.split(':') as [WpKind, string];
		const generation = state.active as WpGeneration;
		const folder = `${content}/${contentFolder(id[0])}/${id[1]}`;
		const derived = new Set(generation.anachron?.derived);
		removeTree(FS, folder);
		for (const [path, size] of generation.files) {
			const row = derived.has(path) ? derivedRow(path) : path;
			add(`${folder}/${path}`, row, path, size, id, generation);
		}
		// one copy of the polyfills serves every package, so the newest delivery's wins
		if (generation.anachron !== undefined && generation.at >= (runtime?.generation.at ?? 0)) {
			runtime = { id, generation };
		}
	}
	if (runtime !== undefined) {
		const { id, generation } = runtime;
		const size = generation.anachron!.polyfills;
		add(ANACHRON_POLYFILLS, POLYFILLS_ROW, POLYFILLS_ROW, size, id, generation);
	}
	return mounted;
}
