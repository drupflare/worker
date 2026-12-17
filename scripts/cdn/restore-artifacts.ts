/**
 * Populates the gitignored interpreter a clean clone needs, from the public CDN.
 *
 * ```sh
 * bun scripts/cdn/restore-artifacts.ts           # verify, download only what is missing or wrong
 * bun scripts/cdn/restore-artifacts.ts --force   # re-download even when the digest already matches
 * bun scripts/cdn/restore-artifacts.ts --strict  # exit non-zero on a failed fetch, for a build step
 * DRUPFLARE_SKIP_RESTORE=1 bun install       # opt out entirely
 * ```
 *
 * WHY THIS IS A postinstall AND NOT A CI STEP. `src/site-do.ts` imports the interpreter at module
 * scope, so EVERY workers spec needs it to resolve -- clone, edit, `bun run test` and 34 spec files
 * fail to import before a single assertion runs. That is a contributor-onboarding defect that CI
 * merely happened to surface first, and a CI-only download would have left it in place for everyone
 * working locally.
 *
 * NO CREDENTIAL. The bucket is fronted by a custom domain, which is the same property that lets
 * `bun run backup:verify` HEAD every key from CI without a secret.
 *
 * IDEMPOTENT AND HASHED. Every entry carries its size and sha256 in `cdn-manifest.json`, so a file
 * already on disk is verified rather than re-fetched, and a truncated or swapped object fails here
 * with a named reason instead of as a confusing wasm error later.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { emitElasticCall } from '../build/elastic-call';
import { emitUnified } from '../build/unified';
import { emitTunedGlue, glueFor } from '../measure/growth/glue';
import { emitTunedWasm, INITIAL_PAGES, mib } from '../measure/initial/memory';
import {
	ARCHIVED,
	fetchFromCdn,
	MANIFEST_PATH,
	type ArchivedEntry,
	type CdnManifest
} from './backup';
import { emitFolioCodec } from './folio-codec';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** where a restorable mirror is allowed to land, so one bad manifest entry cannot write anywhere */
const RESTORE_ROOTS = ['.interp/', 'assets/drupal/site.sqlite'];

/**
 * What a clean clone needs that it cannot build: the interpreter, and the site database.
 *
 * Taken from the manifest's `mirrors` field rather than hardcoded -- those entries already record
 * where each key belongs on disk. It used to name `vendor/static-control85/php8.5*` as the shipping
 * binary; that stopped being true when the binary moved to `vendor/static-long64/php8.5*`, and the
 * bytes under the old key are the wasm32 arm rather than either of the things its name suggests. Everything else in `vendor/` is the 18-arm measurement
 * fleet the frozen probes read, which is 198 MB and which no contributor needs to run tests.
 *
 * `assets/drupal/site.sqlite` IS THE OTHER ONE, and it is the reason `bun run build:local` could not
 * finish on a clean checkout: it is hand-trimmed, nothing in the repository regenerates it, and it is
 * gitignored -- so the `sql` step, whose own note calls it "the TRACKED site.sqlite", had no input.
 * The bucket has carried it all along. With it restorable, every remaining artifact is buildable from
 * source and a lane with no release is a lane that builds rather than a lane that skips.
 */
function wanted(manifest: CdnManifest): ArchivedEntry[] {
	return [...(manifest.archived ?? ARCHIVED)].filter((e) =>
		RESTORE_ROOTS.some((root) => e.mirrors?.startsWith(root))
	);
}

/** whether the file at `path` already has this digest; the local file IS the cache */
function current(path: string, sha256: string, bytes: number): boolean {
	if (!existsSync(path)) return false;
	const body = readFileSync(path);
	if (body.length !== bytes) return false;
	return createHash('sha256').update(body).digest('hex') === sha256;
}

async function restore(entry: ArchivedEntry, target: string): Promise<void> {
	const res = await fetchFromCdn(entry.key, {
		headers: { 'accept-encoding': 'identity' }
	});
	if (!res.ok) throw new Error(`${entry.key}: HTTP ${res.status}`);
	const body = new Uint8Array(await res.arrayBuffer());
	if (body.length !== entry.bytes) {
		throw new Error(`${entry.key}: got ${body.length} bytes, manifest says ${entry.bytes}`);
	}
	const sha = createHash('sha256').update(body).digest('hex');
	if (sha !== entry.sha256) {
		throw new Error(`${entry.key}: sha256 ${sha}, manifest says ${entry.sha256}`);
	}
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, body);
}

if (import.meta.main) {
	// an opt-out matters because this is a postinstall: a contributor on a metered connection, or one
	// who only wants to read the source, should not be made to pull 13 MB to run `bun install`
	if (process.env.DRUPFLARE_SKIP_RESTORE) {
		console.log('restore-artifacts: skipped (DRUPFLARE_SKIP_RESTORE)');
		process.exit(0);
	}

	const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST_PATH), 'utf8')) as CdnManifest;
	const force = process.argv.includes('--force');
	// a postinstall must never fail; `bun run build:local` calls the same script as a STEP, where a
	// silent success would hand the next step a missing interpreter and fail somewhere unrelated
	const strict = process.argv.includes('--strict');

	let fetched = 0;
	let held = 0;
	for (const entry of wanted(manifest)) {
		const target = join(ROOT, entry.mirrors as string);
		if (!force && current(target, entry.sha256, entry.bytes)) {
			held++;
			continue;
		}
		// A FILE THE REPOSITORY TRACKS IS NOT THE BUCKET'S TO REPLACE, and this is not a
		// hypothetical: `assets/drupal/site.sqlite` is committed, its manifest entry named an older
		// lineage, and every `bun install` quietly restored the older one -- undoing the
		// container-cid repair and turning `tests/node/pack/container-cid.spec.ts` red on a working tree
		// nobody had edited. For an UNTRACKED artifact the bucket is the source of truth and the
		// download is right; for a tracked one the commit is, so this reports and moves on
		if (entry.tracked === true && existsSync(target)) {
			held++;
			console.warn(
				`restore-artifacts: ${entry.mirrors} differs from the manifest and is tracked in git; ` +
					'left alone. Update the manifest and the bucket, or the entry is stale.'
			);
			continue;
		}
		try {
			await restore(entry, target);
			fetched++;
			console.log(
				`restore-artifacts: ${entry.mirrors} (${entry.bytes} bytes, sha256 verified)`
			);
		} catch (e) {
			// NEVER fail the install. A contributor offline, or behind a proxy, still gets a working
			// checkout: the vitest config stubs the interpreter and names the specs it skipped, so the
			// failure mode is reduced coverage with a printed reason rather than a broken `bun install`
			console.warn(
				`restore-artifacts: could not fetch ${entry.key}: ${(e as Error).message}` +
					(strict
						? ''
						: '\n  the test lane will stub the interpreter and skip the specs that boot it.')
			);
			process.exit(strict ? 1 : 0);
		}
	}
	// AFTER verification, never instead of it. The shipping seam imports the TUNED glue, whose
	// growth step is `SHIPPING_STEP` rather than emscripten's 0.20 -- measured, 0.20 does not fit
	// an authenticated render inside the 128 MiB isolate at all
	try {
		console.log(`restore-artifacts: tuned glue -> ${emitTunedGlue(ROOT)}`);
	} catch (e) {
		console.warn(`restore-artifacts: could not emit the tuned glue: ${(e as Error).message}`);
		if (strict) process.exit(1);
	}
	// and the other half of the same budget: INITIAL_MEMORY lives in the binary's memory section,
	// where no env var reaches it. At the published 96 MiB an object five renders old holds 125.83
	// of the 128 MiB isolate; at 80 it holds 119.58. See `initial/memory.ts` for the whole curve
	try {
		const out = emitTunedWasm(ROOT);
		console.log(`restore-artifacts: tuned interpreter -> ${out} (${mib(INITIAL_PAGES)} MiB)`);
	} catch (e) {
		console.warn(
			`restore-artifacts: could not emit the tuned interpreter: ${(e as Error).message}`
		);
		if (strict) process.exit(1);
	}
	// the unified module is what the shipping seam imports, so it is built from the tuned one
	// above and checked against config/unified.lock.json; a mismatch is a failed restore
	try {
		const u = emitUnified(ROOT);
		console.log(
			`restore-artifacts: unified interpreter -> ${u.bytes} bytes, ${u.exports} exports, ${u.clones} clones`
		);
	} catch (e) {
		console.warn(
			`restore-artifacts: could not build the unified interpreter: ${(e as Error).message}`
		);
		if (strict) process.exit(1);
	}
	// the continuation store imports the page codec as a compiled module, which workerd needs
	try {
		console.log(`restore-artifacts: folio codec -> ${await emitFolioCodec(ROOT)}`);
	} catch (e) {
		console.warn(`restore-artifacts: could not emit the folio codec: ${(e as Error).message}`);
		if (strict) process.exit(1);
	}
	// a missing folio checkout is a skip, since only the paged integration specs use the call arm
	try {
		const elastic = await emitElasticCall(ROOT);
		console.log(
			elastic.state === 'built'
				? `restore-artifacts: elastic call arm -> ${elastic.module} (${elastic.bytes} bytes)`
				: `restore-artifacts: elastic call arm ${elastic.reason}`
		);
	} catch (e) {
		console.warn(
			`restore-artifacts: could not build the elastic call arm: ${(e as Error).message}`
		);
		if (strict) process.exit(1);
	}
	// the wasm64 arm, when its build is present. Never fetched -- `phasm` publishes it separately
	// and it is an experiment rather than a shipping artifact -- so its absence is silent. What is
	// NOT silent is running the gate against emscripten's 0.20 while production runs 0.05, which is
	// what the manual substitution left open
	if (existsSync(resolve(ROOT, glueFor('wasm64')))) {
		try {
			console.log(`restore-artifacts: tuned wasm64 glue -> ${emitTunedGlue(ROOT, 'wasm64')}`);
		} catch (e) {
			console.warn(
				`restore-artifacts: wasm64 glue present but not tunable: ${(e as Error).message}`
			);
			if (strict) process.exit(1);
		}
	}

	console.log(
		`restore-artifacts: ${fetched} downloaded, ${held} already current` +
			(fetched > 0 ? '' : ' (nothing to do)')
	);
}
