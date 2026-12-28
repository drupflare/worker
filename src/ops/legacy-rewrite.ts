/**
 * Runs anachron's rewrites over a delivered Drupal 7 to 10 extension as the files that run are
 * derived from the uploaded ones. The uploaded bytes stay in the revision blobs unchanged.
 *
 * @module
 */

import { buildContext, coreCollisions, rewriteFile, type Collision } from '@drupflare/anachron';
import { admitsCore } from './composer/package-install';

type File = { path: string; source: string };

/** whether an info file names a core that leaves out Drupal 11; one naming none is left to core */
function namesOlderCore(info: string): boolean {
	const line = /^core_version_requirement:\s*['"]?([^'"#\n]+)/m.exec(info)?.[1];
	if (line === undefined) return /^core:\s*['"]?([5-9]|10)\.x/m.test(info);
	return !line.split('||').some((range) => {
		const found = /^\s*(\^|~|>=?)?\s*(\d+)/.exec(range);
		if (found === null) return false;
		const major = Number(found[2]);
		return found[1]?.startsWith('>') ? major <= 11 && !range.includes('<') : major === 11;
	});
}

/** only the shallowest ones: test modules deeper in a current package often name no core */
function topInfos(files: readonly File[]): File[] {
	const infos = files.filter((file) => file.path.endsWith('.info.yml'));
	const depth = (file: File): number => file.path.split('/').length;
	const top = Math.min(...infos.map(depth));
	return infos.filter((file) => depth(file) === top);
}

/**
 * Whether the site needs anachron for a package: it is legacy code, or it declares a core, older or
 * newer, that leaves this one out.
 */
export function needsAnachron(files: readonly File[]): boolean {
	if (isLegacyPackage(files)) return true;
	return topInfos(files).some((file) => {
		const need = /^core_version_requirement:\s*['"]?([^'"#\n]+)/m.exec(file.source)?.[1];
		return !admitsCore({ require: { 'drupal/core': need?.trim() } });
	});
}

/** whether a package holds a Drupal 7 info file */
export function isDrupalSeven(files: readonly File[]): boolean {
	const paths = new Set(files.map((file) => file.path));
	return files.some((f) => f.path.endsWith('.info') && !paths.has(`${f.path}.yml`));
}

/** whether a package is an extension Drupal 11 would not load as it is */
export function isLegacyPackage(files: readonly File[]): boolean {
	if (isDrupalSeven(files)) return true;
	return topInfos(files).some((file) => namesOlderCore(file.source));
}

/** the core collision rows of each directory holding Drupal 7 info files, by module name */
function collisionRows(input: ReadonlyMap<string, string>): Map<string, Collision[]> {
	const dirs = new Map<string, string[]>();
	for (const path of input.keys()) {
		const found = /^(.*)\/([^/]+)\.info$/.exec(path);
		if (found === null) continue;
		const [, dir, name] = found as unknown as [string, string, string];
		dirs.set(dir, [...(dirs.get(dir) ?? []), name]);
	}
	const rows = new Map<string, Collision[]>();
	for (const [dir, modules] of dirs) {
		const under = new Map([...input].filter(([path]) => path.startsWith(`${dir}/`)));
		const found = coreCollisions(under);
		for (const name of modules) rows.set(name, found);
	}
	return rows;
}

/**
 * The files that run for a delivered package.
 *
 * A current package comes back as it is. A legacy one gets removed syntax rewritten, and a Drupal 7
 * one also its `.info.yml` and the moves of a module whose name core uses, so paths can differ from
 * the uploaded ones.
 */
export function legacyRewrite<T extends File>(files: T[]): T[] {
	if (!isLegacyPackage(files)) return files;
	const byPath = new Map(files.map((file) => [file.path, file]));
	const input = new Map(files.map((file) => [file.path, file.source]));
	const context = buildContext(input, { renameCoreCollisions: collisionRows(input) });
	const out = new Map<string, T>();
	for (const file of files) {
		const slice = context.files[file.path];
		if (slice === undefined) continue;
		for (const written of rewriteFile(file.path, file.source, slice).outputs) {
			if (context.owners[written.path] !== file.path) continue;
			const owner = byPath.get(file.path) as T;
			out.set(written.path, { ...owner, path: written.path, source: written.body });
		}
	}
	return [...out.values()];
}
