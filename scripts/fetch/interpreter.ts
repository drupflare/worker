/**
 * Fetches an interpreter from a `phasm` workflow artifact into `.interp/` and packs it.
 *
 * The binaries this worker runs are built by `phasm` and published as workflow artifacts. Until now
 * the only copy lived in `vendor/`, hand-placed, on one machine -- so a clean clone could not
 * reproduce a deploy, and the PHP 8.5 seam existed only because an artifact had been copied in by
 * hand.
 *
 * Writes to `.interp/`, never to `vendor/`: that directory holds unreproducible hand-built
 * binaries and is the one permanent loss available in this repo.
 *
 * ```sh
 * bun scripts/fetch/interpreter.ts long64 8.5
 * bun scripts/fetch/interpreter.ts long64 8.5 4102938475 --pin
 * ```
 *
 * @see scripts/pack/wasm/brotli.ts which this calls to produce the shipped frame
 * @see src/runtime/php-binary-85.ts for the seam that imports the result
 * @see .github/workflows/interpreter.yml which drives this from a phasm publish
 */

import { interpreterFiles, sha256File } from '@drupflare/buildsmith/hosts/node';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packWasmBrotli } from '../pack/wasm/brotli';

const OUT_DIR = '.interp';
const REPO = process.env.PHASM_REPO ?? 'drupflare/phasm';

/** where the pin lands; tracked, unlike everything else this script writes */
export const PIN_PATH = 'interp.lock.json';

/** what one fetch produced, in the shape the pin and the workflow summary both read */
export type FetchResult = {
	wasm: string;
	glue: string;
	frame: string;
	raw: number;
	packed: number;
	artifactId: string;
	/** true when the binary was already on disk and no artifact was downloaded */
	cached?: boolean;
};

/**
 * `interp.lock.json`: which phasm artifact produced the bytes in `.interp/`.
 *
 * The binaries themselves are 9-12 MB and gitignored, so this is the only part of an interpreter
 * bump that a reviewer can read. It records the artifact id because phasm rebuilds the same rc to
 * different bytes -- 12,218,400 then 12,218,393 -- so "the newest artifact" does not name a build.
 *
 * Version 2 dropped `frame.declared`. It read the inflated length back out of the zstd frame header,
 * and the frame is brotli now, which has no such field. Nothing is lost: `files[].sha256` already
 * content-addresses the frame, which is the stronger identity the declared length was standing in
 * for.
 *
 * `files` NAMES ONLY WHAT WAS DOWNLOADED, and it named the frame until 2026-09-10. A frame is packed
 * from the wasm on this machine, so its bytes are already determined by an entry beside it -- and
 * the shipping seam stopped importing one when the compressed bundle limit was removed. The stale
 * entry outlived two switches, zstd to brotli and then brotli to raw, so the pin named a
 * `php8.5.wasm.zst` compressed from a binary no longer on disk. `cdn-manifest.json` mirrors these
 * same two files and `interp/pin-agreement.spec.ts` holds the pair together.
 */
export type InterpreterPin = {
	name: 'drupflare-interpreter-pin';
	version: 2;
	repo: string;
	variant: string;
	phpVersion: string;
	artifactId: string;
	frame: { raw: number; packed: number };
	files: { path: string; bytes: number; sha256: string }[];
};

function run(cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
}

/**
 * Content-addresses a completed fetch.
 *
 * @param result - what {@link fetchInterpreter} returned; every path in it is read from disk
 * @param variant - the phasm rc name the bytes were built from
 * @param phpVersion - the version in the asset filenames
 */
export function buildPin(
	result: FetchResult,
	variant: string,
	phpVersion: string,
	repo = REPO
): InterpreterPin {
	return {
		name: 'drupflare-interpreter-pin',
		version: 2,
		repo,
		variant,
		phpVersion,
		artifactId: result.artifactId,
		frame: { raw: result.raw, packed: result.packed },
		files: [result.wasm, result.glue].sort().map((path) => ({
			path,
			bytes: statSync(path).size,
			sha256: sha256File(path)
		}))
	};
}

/**
 * The pristine glue a tuned one is emitted from, so a fetch can be compared against the seam.
 *
 * The seam imports `.tuned.mjs`, which `cdn/restore-artifacts.ts` derives from the download; a fetch
 * writes only the pristine file. Comparing them raw made {@link assertSeamImports} throw on EVERY
 * fetch, so `bun run build:wasm` could not complete at all.
 */
export function pristineGlue(path: string): string {
	return path.replace(/-worker\.tuned\.mjs$/, '-worker.mjs');
}

/**
 * The pristine wasm a tuned one is emitted from, for the same comparison as {@link pristineGlue}.
 *
 * The seam imports `.tuned.wasm` (`emitTunedWasm()` rewrites the memory import) and a fetch writes
 * only the pristine file, so every fetch against the canonical config threw and the interpreter
 * workflow never wrote a pin.
 */
export function pristineWasm(path: string): string {
	return path.replace(/\.tuned\.wasm$/, '.wasm');
}

/**
 * Asserts the canonical config's binary seam imports the files this fetch just wrote.
 *
 * Without it a fetch for the wrong PHP version succeeds, writes `.interp/php8.3.*`, and leaves the
 * seam importing the `php8.5.*` files it already had -- so the bundle builds, the size gate passes,
 * and what was measured is the incumbent interpreter. A hydrated tree makes that the DEFAULT
 * outcome, because hydrate restores the incumbent first.
 *
 * IT CHECKS THE DOWNLOAD, NOT THE FRAME, and checking the frame made `bun run build:wasm`
 * unrunnable on the canonical config. `php-binary-raw.ts` imports the wasm uncompressed, so a frame
 * is never among the seam's imports and the guard fired on every fetch. Only the bench and
 * `experiments/wrangler/` configs still name one, and this reads `wrangler.jsonc`.
 *
 * @param root - the checkout holding `wrangler.jsonc`
 * @throws naming both sides, because the failure is a version mismatch and not a missing file.
 */
export function assertSeamImports(root: string, result: FetchResult): void {
	const imports = interpreterFiles(root).map((path) => pristineWasm(pristineGlue(path)));
	const missing = [result.wasm, result.glue].filter((path) => !imports.includes(path));
	if (missing.length) {
		throw new Error(
			`the aliased seam imports ${imports.join(', ')} and this fetch wrote ` +
				`${missing.join(', ')}, so the bundle would ship the interpreter already on disk. ` +
				'Fetch the version the seam names, or pass --any-version to keep the files anyway.'
		);
	}
}

/** the two paths a fetch lands, before the frame is packed from them */
export function interpreterPaths(
	phpVersion: string,
	outDir = OUT_DIR
): { wasm: string; glue: string } {
	return {
		wasm: join(outDir, `php${phpVersion}.wasm`),
		glue: join(outDir, `php${phpVersion}-worker.mjs`)
	};
}

/**
 * Whether the binary is already on disk, so the 12 MB artifact download can be skipped.
 *
 * `bun install` restores exactly these two files from the public CDN, verified by sha256, and they
 * are the same bytes this script would pull from phasm. Downloading them again to overwrite them
 * with themselves is the largest avoidable cost in a rebuild, and it is the one that needs `gh`
 * auth -- so the cache is also what keeps a rebuild credential-free.
 */
export function interpreterIsCurrent(phpVersion: string, outDir = OUT_DIR): boolean {
	const { wasm, glue } = interpreterPaths(phpVersion, outDir);
	return [wasm, glue].every((p) => existsSync(p) && statSync(p).size > 0);
}

/**
 * Downloads one variant's `.wasm` and its glue, then packs the wasm.
 *
 * @param variant - a phasm rc name, e.g. `long64`
 * @param phpVersion - the version in the asset filenames, e.g. `8.5`
 * @param artifactId - a phasm Actions artifact id; defaults to the newest unexpired one
 * @param force - download even when {@link interpreterIsCurrent}; an explicit artifact id implies it
 */
export function fetchInterpreter(
	variant: string,
	phpVersion: string,
	artifactId?: string,
	force = false
): FetchResult {
	mkdirSync(OUT_DIR, { recursive: true });

	if (!force && artifactId === undefined && interpreterIsCurrent(phpVersion)) {
		const { wasm, glue } = interpreterPaths(phpVersion);
		const { raw, packed, out } = packWasmBrotli(wasm, OUT_DIR);
		return {
			wasm,
			glue,
			frame: out,
			raw,
			packed,
			artifactId: 'cached',
			cached: true
		};
	}

	// THE ARTIFACTS API, NOT `gh run list`, and two earlier versions of this got it wrong. phasm's
	// newest RELEASE carries no assets at all, so release-asset download fails outright; and picking
	// "the newest successful run" picks a lint run, whose commit has no interpreter artifact. Asking
	// for artifacts by NAME is independent of which workflow produced them and of run ordering.
	const id =
		artifactId ??
		run('gh', [
			'api',
			`repos/${REPO}/actions/artifacts?per_page=100`,
			'--jq',
			`[.artifacts[] | select(.name | startswith("phasm-${variant}-")) | select(.expired == false)] | .[0].id`
		]).trim();
	if (!id || id === 'null') {
		throw new Error(`no unexpired artifact named phasm-${variant}-* on ${REPO}`);
	}

	const zip = join(OUT_DIR, `${variant}.zip`);
	run('bash', ['-c', `gh api repos/${REPO}/actions/artifacts/${id}/zip > ${zip}`]);
	run('bash', ['-c', `cd ${OUT_DIR} && unzip -o -q ${variant}.zip && rm -f ${variant}.zip`]);

	const base = `phasm-${variant}-php${phpVersion}-worker.mjs`;
	const gotWasm = join(OUT_DIR, 'dist', `${base}.wasm`);
	const gotGlue = join(OUT_DIR, 'dist', base);
	for (const f of [gotWasm, gotGlue]) {
		if (!existsSync(f)) {
			throw new Error(`${f} is not in artifact ${id}; is the variant or php version wrong?`);
		}
	}

	const wasm = join(OUT_DIR, `php${phpVersion}.wasm`);
	const glue = join(OUT_DIR, `php${phpVersion}-worker.mjs`);
	renameSync(gotWasm, wasm);
	renameSync(gotGlue, glue);

	const { raw, packed, out } = packWasmBrotli(wasm, OUT_DIR);
	return { wasm, glue, frame: out, raw, packed, artifactId: String(id) };
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const [variant, phpVersion, artifactId] = args.filter((a: string) => !a.startsWith('--'));
	if (!variant || !phpVersion) {
		console.error(
			'usage: bun scripts/fetch/interpreter.ts <variant> <php-version> [artifact-id]' +
				' [--pin] [--any-version] [--force] [--cached]'
		);
		console.error('   eg: bun scripts/fetch/interpreter.ts long64 8.5');
		process.exit(2);
	}
	// a pin records WHICH artifact produced the bytes, so it cannot be written from a cached run.
	// `--cached` is for the one case where that is unrecoverable: the shipping binary's artifact
	// has expired off phasm and the only copy left is the one `cdn/restore-artifacts.ts` verified
	const force =
		args.includes('--force') || (args.includes('--pin') && !args.includes('--cached'));
	const result = fetchInterpreter(variant, phpVersion, artifactId, force);
	if (!args.includes('--any-version')) assertSeamImports(process.cwd(), result);
	console.log(
		`${result.wasm}  raw=${result.raw}  packed to ${result.packed} brotli bytes` +
			(result.cached ? '  [already on disk, --force re-downloads]' : '')
	);
	console.log(`${result.frame}`);
	console.log(`${result.glue}`);
	if (args.includes('--pin')) {
		const pin = buildPin(result, variant, phpVersion);
		writeFileSync(PIN_PATH, JSON.stringify(pin, null, '\t') + '\n');
		console.log(`${PIN_PATH}  pins artifact ${pin.artifactId} on ${pin.repo}`);
	}
	console.log('the seam that imports these is src/runtime/php-binary-85.ts');
}
