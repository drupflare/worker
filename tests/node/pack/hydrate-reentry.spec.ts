import { parseJsonc } from '@drupflare/buildsmith/bake';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markHydrating, reentered, REENTRY_VAR } from '../../../scripts/hydrate/flag';

/**
 * The cycle that took three CI lanes down on 2026-09-12, pinned at each of its three links.
 *
 * `wrangler.jsonc` runs `bun run hydrate` before every `dev` and every `--dry-run`. A build step that
 * spawns `wrangler dev --local` while the tree is still missing a marker makes hydrate read it as
 * incomplete, find no release, and start another build. Each level forked another Drupal build until
 * the runner was reclaimed.
 */

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const readJsonc = (path: string) => parseJsonc(readFileSync(path, 'utf8'));

describe('the flag that stops a build hydrating itself', () => {
	it('reads false on an environment that does not carry it', () => {
		expect(reentered({})).toBe(false);
		expect(reentered({ [REENTRY_VAR]: '0' })).toBe(false);
	});

	it('is set into the environment a child will inherit', () => {
		const env: Record<string, string | undefined> = {};
		markHydrating(env);
		expect(reentered(env)).toBe(true);
	});
});

describe('the three links of the cycle', () => {
	it('wrangler still runs hydrate as its build command, which is the first link', () => {
		const config = readJsonc(resolve(ROOT, 'wrangler.jsonc')) as {
			build?: { command?: string };
		};
		expect(config.build?.command).toContain('hydrate');
	});

	// Buildsmith's booted bake sets the flag on the wranglers it spawns itself
	it('marks the flag in every script here that spawns wrangler', () => {
		for (const script of ['scripts/measure/collect-metrics.ts', 'scripts/check/bundle.ts']) {
			expect(readFileSync(resolve(ROOT, script), 'utf8')).toContain('markHydrating(');
		}
	});
});

// a tree without the aggregates degrades quietly: the substitution matches no library
describe('the aggregates the shipping config expects', () => {
	it('are the lever the canonical config turns on', () => {
		const config = readJsonc(resolve(ROOT, 'wrangler.jsonc')) as {
			vars?: Record<string, string>;
		};
		expect(config.vars?.['ASSET_AGGREGATES']).toBe('1');
	});
});

/**
 * The release lane's own verification step, which was verifying the wrong tree.
 *
 * `release.yml` builds every artifact with `build:local`, then hydrates from the payload, then
 * checks the hydrated tree. Without `--force` the middle step takes hydrate's already-hydrated exit
 * and returns 0, so the checks assert the BUILT tree and the payload's completeness is never tested
 * -- the same shape as a `--verify` that passes against a file the artifact does not contain.
 */
describe('the release lane hydrates from the payload it just built', () => {
	const release = readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf8');

	it('builds the packs before it builds the payload', () => {
		expect(release.indexOf('bun run build:local')).toBeLessThan(
			release.indexOf('bun run release:payload')
		);
	});

	it('forces the hydrate, or the step is a no-op on the tree it just built', () => {
		const step = /bun scripts\/hydrate\.ts([^\n]*)/.exec(release)?.[1] ?? '';
		expect(step, 'the release hydrate step is missing').not.toBe('');
		expect(step).toContain('--from=');
		expect(step, 'without --force this exits on "already hydrated"').toContain('--force');
	});

	it('verifies the tree after the hydrate, never the one it built', () => {
		// named by SCRIPT rather than by step name or env var. This asserted `REQUIRE_ARTIFACTS: '1'`
		// until 2026-09-19, when the second full suite came out of this lane and took that env block
		// with it -- `indexOf` then answered -1 and the comparison passed the wrong way round.
		const hydrate = release.indexOf('bun scripts/hydrate.ts');
		expect(hydrate).toBeGreaterThanOrEqual(0);
		for (const check of ['release:check', 'release:smoke']) {
			const at = release.indexOf(check);
			expect(at, `release.yml runs ${check}`).toBeGreaterThanOrEqual(0);
			expect(hydrate, `${check} runs after the hydrate`).toBeLessThan(at);
		}
	});
});
