/**
 * Dry-runs both deploy configs and refuses a bundle over the Worker size limit.
 *
 * ```sh
 * bun scripts/check/bundle.ts
 * ```
 */
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { markHydrating } from '../hydrate/flag';
import { SIZE_CEILING, measureBundle } from '../measure/bundle-size';

/** the configs a payload is deployed with: the open-source one and the managed one */
export const DEPLOY_CONFIGS = ['wrangler.jsonc', 'wrangler.managed.jsonc'] as const;

/** `gzip:` out of wrangler's output, in bytes; `undefined` when the line is absent */
export function parseWranglerGzipBytes(stdout: string): number | undefined {
	const kib = stdout.match(/gzip:\s*([\d.]+)\s*KiB/)?.[1];
	if (kib !== undefined) return Math.round(parseFloat(kib) * 1024);
	const mib = stdout.match(/gzip:\s*([\d.]+)\s*MiB/)?.[1];
	if (mib !== undefined) return Math.round(parseFloat(mib) * 1024 * 1024);
	return undefined;
}

/** `Total Upload:` out of wrangler's output, which is the figure the size limit applies to */
export function parseWranglerRawBytes(stdout: string): number | undefined {
	const kib = stdout.match(/Total Upload:\s*([\d.]+)\s*KiB/)?.[1];
	if (kib !== undefined) return Math.round(parseFloat(kib) * 1024);
	const mib = stdout.match(/Total Upload:\s*([\d.]+)\s*MiB/)?.[1];
	if (mib !== undefined) return Math.round(parseFloat(mib) * 1024 * 1024);
	return undefined;
}

export function ceilingVerdict(bytes: number): { fits: boolean; headroom: number } {
	return { fits: bytes <= SIZE_CEILING, headroom: SIZE_CEILING - bytes };
}

function checkBundle(root: string, config: string): void {
	const outdir = join(root, 'dist/dry-run', config.replace(/\.jsonc$/, ''));
	// a stale artifact in the outdir is counted by measureBundle
	rmSync(outdir, { recursive: true, force: true });
	// hydration marked off, or wrangler's build command rebuilds the tree being priced
	const env = { ...process.env };
	markHydrating(env);
	const out = execFileSync(
		'./node_modules/.bin/wrangler',
		['deploy', '-c', config, '--dry-run', '--outdir', outdir],
		{ cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], env }
	);
	const bytes = parseWranglerRawBytes(out);
	if (bytes === undefined) throw new Error(`wrangler printed no Total Upload figure:\n${out}`);
	const { fits, headroom } = ceilingVerdict(bytes);
	console.log(
		`${config} bundle ${bytes} uncompressed bytes against ${SIZE_CEILING}: ` +
			`${fits ? `fits, ${headroom} under` : `OVER by ${-headroom}`} ` +
			`(gzip ${parseWranglerGzipBytes(out) ?? 'unreported'}; ` +
			`local instrument reads ${measureBundle(outdir).raw})`
	);
	if (!fits) throw new Error(`the ${config} bundle does not fit the 64 MiB Worker size limit`);
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, '../..');
	for (const config of DEPLOY_CONFIGS) checkBundle(root, config);
}
