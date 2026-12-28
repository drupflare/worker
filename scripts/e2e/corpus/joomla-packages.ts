import type { BakeRuntimeOptions } from '@drupflare/buildsmith/hosts/node/bake-runtime';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PackageEntry {
	name: string;
	url: string;
	sha256: string;
	version: string;
}

type ExtensionSource = NonNullable<BakeRuntimeOptions['extensions']>[number];

function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? walk(path) : [path];
	});
}

// bakeRuntime fetches only public https, so a local zip is read here once its digest is checked
function packageSource(pkg: PackageEntry, work: string): ExtensionSource {
	if (!pkg.url.startsWith('file://'))
		return { kind: 'archive', url: pkg.url, sha256: pkg.sha256 };
	const zip = fileURLToPath(pkg.url);
	const bytes = readFileSync(zip);
	if (createHash('sha256').update(bytes).digest('hex') !== pkg.sha256)
		throw new Error(`${zip} does not match its pinned sha256`);
	const dir = join(work, 'packages', pkg.name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const unzip = spawnSync('unzip', ['-q', zip, '-d', dir], { encoding: 'utf8' });
	if (unzip.status !== 0) throw new Error(`unzip ${zip} failed: ${unzip.stderr.slice(0, 400)}`);
	return {
		kind: 'directory',
		files: walk(dir).map((path) => ({
			path: relative(dir, path),
			bytes: new Uint8Array(readFileSync(path))
		}))
	};
}

/** The extension sources for `packages`, in order; local zips are unpacked under `work`. */
export function packageSources(packages: readonly PackageEntry[], work: string): ExtensionSource[] {
	return packages.map((pkg) => packageSource(pkg, work));
}
