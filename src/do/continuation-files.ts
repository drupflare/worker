import { mkdirp, type MountFS } from '@drupflare/cartridge/fs';
import { binaryToBytes } from '../util/base64';

// MEMFS file bytes live in JavaScript, not linear memory, so a restored heap brings back no file.
const ROOTS = ['/drupal/sites/default/files', '/tmp'];

/** the most changed-file bytes one checkpoint carries; the record is one job-row value */
export const CARRIED_FILE_BYTES = 512 * 1024;

/** a file a slice changed since its boot; `data` is base64 of the whole file */
export interface CarriedFile {
	path: string;
	size: number;
	data: string;
}

/** what a checkpoint carries beyond the memory: changed files, and boot files it removed */
export interface CarriedTree {
	files: CarriedFile[];
	removed: string[];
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
}

interface BootMark {
	at: number;
	paths: Set<string>;
}

const marks = new WeakMap<object, BootMark>();

/** records the instant a boot's tree is mounted, and the files present then */
export function markTreeBoot(FS: object): void {
	const at = Date.now();
	marks.set(FS, { at, paths: new Set(treePaths(FS as CarryFS)) });
}

/** the changed files and removed boot files under the writable roots, and their raw byte total */
export function captureTree(FS: object): CarriedTree & { bytes: number } {
	const fs = FS as CarryFS;
	const mark = marks.get(FS);
	const since = mark?.at ?? 0;
	const now = new Set(treePaths(fs));
	const files: CarriedFile[] = [];
	let bytes = 0;
	for (const path of now) {
		const { node } = fs.lookupPath(path, { follow: false });
		// the boot remounts an unwritten pack file, so only changed ones travel
		if (!node.cfwDirty && (node.timestamp ?? 0) < since) continue;
		const size = fs.stat(path).size;
		bytes += size;
		files.push({ path, size, data: toBase64(fs.readFile(path)) });
	}
	const removed = [...(mark?.paths ?? [])].filter((path) => !now.has(path));
	return { files, removed, bytes };
}

/** the raw byte total of a tree's changed files */
export function treeBytes(tree: CarriedTree): number {
	return tree.files.reduce((sum, file) => sum + file.size, 0);
}

/** applies a tree after a boot's mount and before its memory loads */
export function replayTree(FS: object, tree: CarriedTree): void {
	const fs = FS as CarryFS;
	for (const path of tree.removed) {
		if (fs.analyzePath(path).exists) fs.unlink(path);
	}
	for (const file of tree.files) {
		mkdirp(fs, file.path.slice(0, file.path.lastIndexOf('/')));
		fs.writeFile(file.path, binaryToBytes(atob(file.data)));
	}
}

function treePaths(fs: CarryFS): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		if (!fs.analyzePath(dir).exists) return;
		for (const name of fs.readdir(dir)) {
			if (name === '.' || name === '..') continue;
			const path = `${dir}/${name}`;
			const { node } = fs.lookupPath(path, { follow: false });
			if (fs.isDir(node.mode)) walk(path);
			else if (fs.isFile(node.mode)) out.push(path);
		}
	};
	for (const root of ROOTS) walk(root);
	return out;
}

function toBase64(bytes: Uint8Array): string {
	let raw = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(raw);
}
