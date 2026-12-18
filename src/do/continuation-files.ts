import { mkdirp, type MountFS } from '@drupflare/cartridge/fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { binaryToBytes } from '../util/base64';

// MEMFS file bytes live in JavaScript, not linear memory, so a restored heap brings back no file.
const ROOTS = ['/drupal/sites/default/files', '/tmp'];

/** the most encoded bytes one checkpoint carries; half of the 2 MB a Durable Object row value may hold */
export const CARRIED_RECORD_BYTES = 1_000_000;

/** what one carried directory costs against the cap; a tree of empty directories is bounded too */
const DIR_CARRY_BYTES = 64;

/** a file a slice changed since its boot; `data` is base64 of the whole file, or of its deflate when `z` is set */
export interface CarriedFile {
	path: string;
	size: number;
	data: string;
	z?: true;
}

/** what a checkpoint carries beyond the memory: changed files, removed boot files, made and removed directories */
export interface CarriedTree {
	files: CarriedFile[];
	removed: string[];
	/** absent on a checkpoint written before directories were carried */
	dirs?: string[];
	/** boot directories the slice removed; absent on a checkpoint written before they were carried */
	removedDirs?: string[];
}

interface CarryNode {
	mode: number;
	timestamp?: number;
	cfwDirty?: boolean;
}

interface CarryFS extends MountFS {
	analyzePath(path: string): { exists: boolean };
	readdir(path: string): string[];
	lookupPath(path: string, opts?: { follow?: boolean }): { node: CarryNode };
	isDir(mode: number): boolean;
	isFile(mode: number): boolean;
	readFile(path: string): Uint8Array;
	stat(path: string): { size: number };
	unlink(path: string): void;
	rmdir(path: string): void;
}

interface BootMark {
	at: number;
	paths: Set<string>;
	dirs: Set<string>;
}

const marks = new WeakMap<object, BootMark>();

/** records the instant a boot's tree is mounted, and the files and directories present then */
export function markTreeBoot(FS: object): void {
	const at = Date.now();
	const { files, dirs } = treeEntries(FS as CarryFS);
	marks.set(FS, { at, paths: new Set(files), dirs: new Set(dirs) });
}

/** changed files, made directories and removed boot files under the writable roots, with their bytes */
export function captureTree(FS: object): CarriedTree & { bytes: number } {
	const fs = FS as CarryFS;
	const mark = marks.get(FS);
	const since = mark?.at ?? 0;
	const { files: paths, dirs: allDirs } = treeEntries(fs);
	const now = new Set(paths);
	const files: CarriedFile[] = [];
	for (const path of now) {
		const { node } = fs.lookupPath(path, { follow: false });
		// the boot remounts an unwritten pack file, so only changed ones travel
		if (!node.cfwDirty && (node.timestamp ?? 0) < since) continue;
		const bytes = fs.readFile(path);
		const packed = deflateRawSync(bytes);
		files.push(
			packed.length < bytes.length
				? { path, size: bytes.length, data: toBase64(packed), z: true }
				: { path, size: bytes.length, data: toBase64(bytes) }
		);
	}
	const removed = [...(mark?.paths ?? [])].filter((path) => !now.has(path));
	const nowDirs = new Set(allDirs);
	const dirs = allDirs.filter((dir) => !mark?.dirs.has(dir));
	const removedDirs = [...(mark?.dirs ?? [])].filter((dir) => !nowDirs.has(dir));
	const tree = { files, removed, dirs, removedDirs };
	return { ...tree, bytes: treeBytes(tree) };
}

/** the encoded byte total of a tree's changed files and directories, made or removed: what the record holds */
export function treeBytes(tree: CarriedTree): number {
	const fileBytes = tree.files.reduce(
		(sum, file) => sum + file.path.length + file.data.length,
		0
	);
	const dirCount = (tree.dirs?.length ?? 0) + (tree.removedDirs?.length ?? 0);
	return fileBytes + dirCount * DIR_CARRY_BYTES;
}

/** applies a tree after a boot's mount and before its memory loads */
export function replayTree(FS: object, tree: CarriedTree): void {
	const fs = FS as CarryFS;
	for (const path of tree.removed) {
		if (fs.analyzePath(path).exists) fs.unlink(path);
	}
	// deepest first, so a directory is empty by the time its parent goes
	const deepestFirst = [...(tree.removedDirs ?? [])].sort(
		(a, b) => b.split('/').length - a.split('/').length
	);
	for (const dir of deepestFirst) {
		if (fs.analyzePath(dir).exists) fs.rmdir(dir);
	}
	for (const dir of tree.dirs ?? []) mkdirp(fs, dir);
	for (const file of tree.files) {
		mkdirp(fs, file.path.slice(0, file.path.lastIndexOf('/')));
		const raw = binaryToBytes(atob(file.data));
		// no maxOutputLength: a capped inflate truncates silently; the length is checked after
		const bytes = file.z ? inflateRawSync(raw) : raw;
		if (bytes.length !== file.size)
			throw new Error(
				`carried file ${file.path} is ${bytes.length} bytes, expected ${file.size}`
			);
		fs.writeFile(file.path, bytes);
	}
}

/** the files and the directories below the writable roots; a root itself is not listed */
function treeEntries(fs: CarryFS): { files: string[]; dirs: string[] } {
	const files: string[] = [];
	const dirs: string[] = [];
	const walk = (dir: string): void => {
		if (!fs.analyzePath(dir).exists) return;
		for (const name of fs.readdir(dir)) {
			if (name === '.' || name === '..') continue;
			const path = `${dir}/${name}`;
			const { node } = fs.lookupPath(path, { follow: false });
			if (fs.isDir(node.mode)) {
				dirs.push(path);
				walk(path);
			} else if (fs.isFile(node.mode)) files.push(path);
		}
	};
	for (const root of ROOTS) walk(root);
	return { files, dirs };
}

function toBase64(bytes: Uint8Array): string {
	let raw = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(raw);
}
