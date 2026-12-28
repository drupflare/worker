import { existsSync } from 'node:fs';

/**
 * The reachability gate for specs whose subject is a BUILD ARTIFACT, modelled on
 * `tests/e2e/helpers/endpoint.ts`.
 *
 * Every build artifact a spec might depend on, with the command that produces it.
 */
const PRODUCED_BY: Record<string, string> = {
	'assets/driver.json': 'bun run build:local -- --cms=drupal --no-boot',
	'assets/drupal/twig-bake.json': 'bun run build:local -- --cms=drupal --no-boot',
	'assets/drupal-pf/core.pf.json': 'bun run build:local -- --cms=drupal --no-boot',
	'assets/drupal-pf/core.pf.bin': 'bun run build:local -- --cms=drupal --no-boot',
	// structurally equivalent, NOT byte-identical: an install mints a fresh hash salt and UUIDs
	'assets/drupal/site.sqlite':
		'bun run build:site-db:drupal <out> (verify with bun run check:site-db:drupal <out>)',
	'assets/drupal-sql': 'bun run build:local -- --cms=drupal --no-boot',
	'.interp/php8.5-worker.tuned.mjs': 'bun run restore:artifacts',
	'.interp/php8.5.tuned.wasm': 'bun run restore:artifacts',
	'.interp/php8.5.unified.wasm': 'bun run restore:artifacts',
	'.interp/php8.5-worker.unified.mjs': 'bun run restore:artifacts',
	'.interp/php8.5.unified.json': 'bun run restore:artifacts',
	// not an asset but the same kind of dependency: the fetched Drupal tree, which
	// `unicode-corpus.spec.ts` sweeps as its SUBJECT
	'drupal-src/vendor/symfony/polyfill-iconv/Iconv.php': 'bun run fetch:drupal'
};

/**
 * Whether a spec depending on these artifacts should skip.
 *
 * @param paths
 *   Repo-relative artifact paths the spec cannot run without.
 * @returns
 *   `true` to skip. Never returns `true` in a lane that set `REQUIRE_ARTIFACTS` -- it throws instead.
 * @throws
 *   When `REQUIRE_ARTIFACTS` is set and any artifact is missing, naming each one and how to build it.
 */
export function artifactGate(paths: string[]): boolean {
	const missing = paths.filter((p) => !existsSync(p));
	if (missing.length === 0) return false;
	if (process.env.REQUIRE_ARTIFACTS) {
		const how = missing
			.map((p) => `  ${p} <- ${PRODUCED_BY[p] ?? 'unknown producer'}`)
			.join('\n');
		throw new Error(
			`build artifacts missing, and REQUIRE_ARTIFACTS says this lane has them:\n${how}\n` +
				'Hydrate the release payload first (bun run hydrate), build them, or unset ' +
				'REQUIRE_ARTIFACTS to narrow what this lane claims to cover.'
		);
	}
	return true;
}

/**
 * Whether the artifacts in this tree were BUILT rather than shipped.
 *
 * `build/local.ts` produces a SUPERSET of the published pack -- 19.74 MB against 11.49 -- because the
 * shipped file list came from a traced run a checkout does not have, so the bootstrap globs every
 * non-test file. `assets:drupal:container` then rewrites `assets/drupal/site.sqlite` in place, which is a
 * TRACKED artifact with a `cdn-manifest.json` entry.
 *
 * Both are correct for that lane and neither is true of a released tree, so a spec whose subject is
 * the SHIPPED bytes -- a pinned row count, a manifest digest -- cannot pass against one and should
 * say so rather than be relaxed for everybody. A spec asserting a PROPERTY (no credential ships, the
 * chunks replay) still runs, which is what keeps the flag from becoming a way to skip the lane.
 *
 * The lane sets it, because the lane is what knows: nothing on disk distinguishes a built pack from a
 * hydrated one.
 */
export function builtFromSource(): boolean {
	return process.env.PACK_FROM_SOURCE === '1';
}
