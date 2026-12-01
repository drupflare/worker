import { spawnSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

/**
 * Packs the Joomla tree PHP reads into `assets/joomla/pf/`, in the per-file format the lazy mount
 * reads.
 *
 *   bun scripts/pack/joomla.ts [joomla-root] [out-dir]
 *
 * The file list is a rule, not a trace: every `.php` file, the language files, the XML manifests
 * and forms Joomla parses, and the JSON it reads (the asset registries and Composer's installed
 * list). Images, scripts, stylesheets and fonts are browser-only. The `installation/` directory is
 * not packed: the CLI installer deletes it from a baked site. Third-party test and documentation
 * trees under `libraries/vendor` are never loaded.
 */

const ROOT = resolve(import.meta.dirname, '..', '..');

/** directories no request reads, wherever they sit */
const SKIPPED_DIR = /(^|\/)(installation|tests?|Tests?|docs?|examples?|\.git|node_modules)(\/|$)/;

/** whether the packed tree carries this file; `rel` is relative to the Joomla root */
export function isPackedFile(rel: string): boolean {
	if (SKIPPED_DIR.test(rel)) return false;
	if (rel.endsWith('.php')) return true;
	if (/\.(ini|xml)$/.test(rel)) return true;
	if (rel.endsWith('.json')) {
		return (
			rel.endsWith('joomla.asset.json') ||
			rel === 'libraries/vendor/composer/installed.json' ||
			rel === 'composer.json'
		);
	}
	return false;
}

function walk(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (entry.isFile()) out.push(full);
	}
}

/** the packed files under a Joomla root, sorted, as `{ p }` entries the packer reads */
export function listPackedFiles(root: string): { p: string }[] {
	const all: string[] = [];
	walk(root, all);
	return all
		.map((f) => relative(root, f).split('\\').join('/'))
		.filter(isPackedFile)
		.sort()
		.map((p) => ({ p }));
}

if (import.meta.main) {
	const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
	const root = resolve(args[0] ?? join(ROOT, 'joomla-src'));
	const out = resolve(args[1] ?? join(ROOT, 'assets/joomla/pf'));
	if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
		console.error(`no Joomla tree at ${root}; run bun run fetch:joomla`);
		process.exit(1);
	}
	const list = listPackedFiles(root);
	const dir = mkdtempSync(join(tmpdir(), 'cfw-pack-joomla-'));
	const listPath = join(dir, 'list.json');
	writeFileSync(listPath, JSON.stringify(list));
	mkdirSync(out, { recursive: true });
	const run = spawnSync(
		process.execPath,
		[join(ROOT, 'scripts/pack/perfile.ts'), root, out, listPath],
		{ stdio: 'inherit' }
	);
	unlinkSync(listPath);
	rmdirSync(dir);
	console.log(`${list.length} files`);
	process.exit(run.status ?? 1);
}
