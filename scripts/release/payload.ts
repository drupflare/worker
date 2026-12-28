/**
 * Cuts the release payload into `dist/`, or with `--bundles` the managed release and the box bundle.
 *
 * ```sh
 * bun scripts/release/payload.ts                                  # dist/drupflare-worker-<version>.tar.gz + SHA256SUMS
 * bun scripts/release/payload.ts --bundles --tag=v1.0.5 --commit=<40 hex>  # managed/ tree, both tarballs, their SHA256SUMS lines
 * ```
 *
 * The build is `writePayloadFiles` and `writeBundles` in `@drupflare/buildsmith/hosts/node`. This
 * file reads the flags and the package version and nothing else. The two modes are two workflow
 * steps because hydrate reads the payload before the bundles are built from the hydrated tree.
 */

import type { PayloadCms } from '@drupflare/buildsmith/bake';
import { writeBundles, writePayloadFiles } from '@drupflare/buildsmith/hosts/node';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');

function arg(name: string): string | undefined {
	const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
	return hit?.slice(name.length + 3);
}

async function main(): Promise<void> {
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
	const version = arg('version') ?? pkg.version;
	const tag = arg('tag') ?? `v${version}`;
	const commit =
		arg('commit') ??
		execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
	const out = resolve(root, arg('out') ?? 'dist');

	if (process.argv.includes('--bundles')) {
		const report = await writeBundles({ checkout: root, tag, commit, out });
		console.log(
			JSON.stringify(
				{ release: report.release, managed: report.managedTarball, box: report.boxTarball },
				null,
				2
			)
		);
		return;
	}
	const cms = arg('cms')?.split(',') as PayloadCms[] | undefined;
	const report = await writePayloadFiles({
		checkout: root,
		version,
		commit,
		out,
		cms,
		allowSeededCredentials: process.argv.includes('--allow-seeded-credentials')
	});
	console.log(
		JSON.stringify(
			{
				release: version,
				files: report.manifest.totals.files,
				payloadBytes: report.manifest.totals.bytes,
				tarball: report.name,
				sha256: report.sha256
			},
			null,
			2
		)
	);
}

await main();
