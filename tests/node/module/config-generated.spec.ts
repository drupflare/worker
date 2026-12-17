import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { censusPackages } from '../../../scripts/census/install';
import {
	readJoomlaExtensionsConfig,
	readModulesConfig,
	readQuotasConfig,
	readWpPackagesConfig,
	renderJoomlaExtensions,
	renderModules,
	renderWpPackages
} from '../../../scripts/gen/config';
import { GENERATED_JOOMLA_EXTENSIONS } from '../../../scripts/generated/joomla-extensions';
import { PREFILL_PATHS } from '../../../scripts/lift/prefill';
import { FREE_QUOTAS } from '../../../scripts/measure/free-envelope';
import { TRAFFIC_MIX } from '../../../scripts/measure/verdict-math';
import { CRON_HOOKS, KNOWN_CRON_HOOKS } from '../../../src/ops/cron';
import { SHIPPING_PACK_CONTRIB, moduleTable } from '../../../src/ops/module/table';
import { MODULE_TIER_NOTES } from '../../../src/ops/module/tiers';
import { compareVersions, resolvePinned } from '../../../src/wordpress/registry';

/**
 * `config/modules.yml` is the declaration; `src/ops/generated/modules.ts` is what the edge reads.
 *
 * A Worker has no filesystem, so the YAML cannot be read at runtime and has to be compiled in. That
 * makes the generated file a second copy, and a second copy is the shape this repository has been
 * bitten by more than any other -- the packed driver, the `drupal/` module tree, the `cache_config`
 * row shadowing its own config. The answer each time is the same: keep the copy, and fail the gate
 * when it disagrees with its source.
 */

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const GENERATED = resolve(ROOT, 'src', 'ops', 'generated', 'modules.ts');

describe('the generated module config', () => {
	it('is what config/modules.yml renders to', () => {
		expect(
			readFileSync(GENERATED, 'utf8'),
			'src/ops/generated/modules.ts is stale; run `bun run gen:config`'
		).toBe(renderModules(readModulesConfig()));
	});

	it('reaches the edge through the consumers rather than only existing', () => {
		// the generated file being correct says nothing about anything importing it, which is the
		// tested-but-never-called shape. Each of these is the exported name the rest of src/ uses
		const config = readModulesConfig();
		const declared = Object.keys(config.modules);

		expect(Object.keys(MODULE_TIER_NOTES).sort()).toEqual(
			declared.filter((n) => config.modules[n]?.why !== undefined).sort()
		);
		expect([...SHIPPING_PACK_CONTRIB].sort()).toEqual(
			declared.filter((n) => config.modules[n]?.shipping).sort()
		);
		expect(Object.keys(CRON_HOOKS).sort()).toEqual(Object.keys(config.cron.policy).sort());
		expect([...KNOWN_CRON_HOOKS].sort()).toEqual([...config.cron.known].sort());
	});

	it('puts every declared module in the table, which is what makes one YAML entry enough', () => {
		// the property the refactor exists for: a module is added by declaring it, and the table --
		// which README.md is compared against -- picks it up with no second edit
		const config = readModulesConfig();
		const rows = new Set(moduleTable().map((r) => r.name));
		const missing = Object.keys(config.modules).filter((n) => !rows.has(n));
		expect(missing, 'declared in config/modules.yml but absent from the table').toEqual([]);
	});

	it('renders a module that is only in the YAML, so the generator is not echoing the TS', () => {
		// the control for the test above: if `renderModules` read the existing constants instead of
		// its argument, every assertion here would pass on a generator that ignores the YAML
		const config = readModulesConfig();
		expect(Object.keys(config.modules)).not.toContain('drupal/probe_only');
		const rendered = renderModules({
			...config,
			modules: {
				...config.modules,
				'drupal/probe_only': { needs: [], why: 'a declaration made by this test' }
			}
		});
		expect(rendered).toContain('drupal/probe_only');
		expect(rendered).toContain('a declaration made by this test');
	});

	it('reaches the installer, which is what closes the loop to the gate', () => {
		// a declared module has to reach `drupal-src`, or the contrib lane has no fixture for it and
		// `module/contrib-verify.spec.ts` answers with a skip. `census/install.ts` reads the same table.
		//
		// no version enters that chain: the installer names packages without constraints, so
		// composer.lock decides what each resolves to
		const declared = Object.keys(readModulesConfig().modules).sort();
		expect([...censusPackages()].sort()).toEqual(declared);
	});

	it('reaches the meter through FREE_QUOTAS, not only through the generated file', () => {
		const declared = readQuotasConfig();
		for (const [key, entry] of Object.entries(declared)) {
			expect(FREE_QUOTAS[key as keyof typeof FREE_QUOTAS], key).toBe(entry.value);
		}
		expect(Object.keys(FREE_QUOTAS).sort()).toEqual(Object.keys(declared).sort());
	});

	it('weights a traffic mix that sums to one, and refuses one that does not', () => {
		const total = Object.values(TRAFFIC_MIX).reduce((n, e) => n + e.weight, 0);
		expect(total).toBeCloseTo(1, 9);
		// every weight carries its reason, which is what stops a number moving without one
		for (const [name, entry] of Object.entries(TRAFFIC_MIX)) {
			expect(entry.why, `${name} has no why`).toBeTruthy();
		}
	});

	it('declares the prefill paths, all rooted', () => {
		expect(PREFILL_PATHS.length).toBeGreaterThan(0);
		for (const p of PREFILL_PATHS) expect(p.startsWith('/'), p).toBe(true);
	});

	it('refuses a cron policy that names a hook the fallback list does not', () => {
		// the two halves are one declaration: a policy for a hook that is not in `known` schedules
		// against a site with no such implementation
		const config = readModulesConfig();
		const path = resolve(ROOT, 'config', 'modules.yml');
		expect(() => readModulesConfig(path)).not.toThrow();
		for (const name of Object.keys(config.cron.policy)) {
			expect(config.cron.known, `${name} has a policy but is not in cron.known`).toContain(
				name
			);
		}
	});
});

describe('the generated WordPress package registry', () => {
	it('is what config/wp-plugins.yml renders to', () => {
		expect(
			readFileSync(resolve(ROOT, 'src', 'wordpress', 'generated', 'packages.ts'), 'utf8'),
			'src/wordpress/generated/packages.ts is stale; run `bun run gen:config`'
		).toBe(renderWpPackages(readWpPackagesConfig()));
	});

	it('reaches the resolver, which takes the highest pinned version', () => {
		const declared = readWpPackagesConfig();
		const versions = Object.keys(declared['classic-editor']?.versions ?? {});
		const pinned = resolvePinned('classic-editor');
		expect('error' in pinned).toBe(false);
		expect((pinned as { version: string }).version).toBe(
			versions.sort((a, b) => compareVersions(a, b)).at(-1)
		);
	});

	const read = (kind: string, digest: string) => {
		const file = join(mkdtempSync(join(tmpdir(), 'wp-registry-')), 'wp-plugins.yml');
		writeFileSync(
			file,
			`packages:\n  demo:\n    kind: ${kind}\n    licence: GPL-2.0-or-later\n    versions:\n      1.0.0:\n        digest: ${digest}\n        php: 7.4\n`
		);
		return () => readWpPackagesConfig(file);
	};

	it('accepts a well-formed entry', () => {
		expect(read('plugin', `sha256:${'a'.repeat(64)}`)()).toHaveProperty('demo');
	});

	it('rejects a digest that is not sha256', () => {
		expect(read('plugin', 'md5:abc')).toThrow(/no sha256 digest/);
	});

	it('rejects a kind that is neither plugin nor theme', () => {
		expect(read('widget', `sha256:${'a'.repeat(64)}`)).toThrow(/not plugin or theme/);
	});

	it('pins every version to a sha256 digest and none is pending', () => {
		for (const [slug, pkg] of Object.entries(readWpPackagesConfig())) {
			for (const [version, row] of Object.entries(pkg.versions)) {
				expect(row.digest, `${slug} ${version}`).toMatch(/^sha256:[0-9a-f]{64}$/);
			}
		}
	});
});

describe('the WordPress corpus registry', () => {
	const corpus = parse(readFileSync(join(ROOT, 'config', 'wp-corpus.yml'), 'utf8')) as {
		rows: string[];
		repos: { id: string; sha: string }[];
	};

	it('parses, with the Drupal corpus check names and at least one repository', () => {
		const drupal = parse(readFileSync(join(ROOT, 'config', 'corpus.yml'), 'utf8')) as {
			rows: string[];
		};
		expect(corpus.rows).toEqual(drupal.rows);
		expect(corpus.repos.length).toBeGreaterThan(0);
	});

	it('pins every repository to a 40 hex commit', () => {
		for (const repo of corpus.repos) {
			expect(repo.sha, repo.id).toMatch(/^[0-9a-f]{40}$/);
		}
	});

	it('gives every repository a unique id', () => {
		const ids = corpus.repos.map((repo) => repo.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe('the generated Joomla extension registry', () => {
	const source = resolve(ROOT, 'config', 'joomla-extensions.yml');
	const declared = parse(readFileSync(source, 'utf8')) as {
		packages: Record<
			string,
			{
				kind: string;
				tier: string;
				licence: string;
				why: string;
				source: string;
				controlEvidence?: string;
				versions: Record<string, Record<string, string>>;
			}
		>;
	};
	const entries = Object.entries(declared.packages);
	const write = (body: string) => {
		const file = join(mkdtempSync(join(tmpdir(), 'joomla-registry-')), 'joomla-extensions.yml');
		writeFileSync(file, body);
		return file;
	};
	const base = (kind = 'plugin', tier = 'light', digest = 'unknown', extra = '') =>
		`packages:\n  demo:\n    kind: ${kind}\n    tier: ${tier}\n    licence: GPL-2.0\n    why: a test entry\n    source: test\n${extra}    versions:\n      '1.0.0':\n        version_date: test\n        download_page: test\n        digest: ${digest}\n        php: '8.3'\n        joomla: test\n`;

	it('is what config/joomla-extensions.yml renders to', () => {
		expect(
			readFileSync(resolve(ROOT, 'scripts', 'generated', 'joomla-extensions.ts'), 'utf8'),
			'scripts/generated/joomla-extensions.ts is stale; run `bun run gen:config`'
		).toBe(renderJoomlaExtensions(readJoomlaExtensionsConfig()));
	});

	it('names the fields every entry and every version needs', () => {
		for (const [slug, pkg] of entries) {
			for (const field of ['kind', 'tier', 'licence', 'why', 'source'] as const) {
				expect(pkg[field], `${slug} ${field}`).toBeTruthy();
			}
			expect(Object.keys(pkg.versions).length, `${slug} versions`).toBeGreaterThan(0);
			for (const [version, v] of Object.entries(pkg.versions)) {
				for (const field of ['version_date', 'download_page', 'digest', 'php', 'joomla']) {
					expect(v[field], `${slug} ${version} ${field}`).toBeTruthy();
				}
			}
		}
	});

	it('holds every digest to sha256 or the literal unknown', () => {
		for (const [slug, pkg] of entries) {
			for (const [version, v] of Object.entries(pkg.versions)) {
				expect(v.digest, `${slug} ${version}`).toMatch(/^(sha256:[0-9a-f]{64}|unknown)$/);
			}
		}
	});

	it('gives every entry a unique slug', () => {
		const raw = readFileSync(source, 'utf8').match(/^ {2}[a-z0-9][a-z0-9-]*:$/gm) ?? [];
		expect(new Set(raw).size).toBe(raw.length);
		expect(raw.length).toBe(entries.length);
	});

	it('uses one of the four tiers', () => {
		for (const [slug, pkg] of entries) {
			expect(['light', 'medium', 'heavy', 'negative-control'], slug).toContain(pkg.tier);
		}
	});

	it('labels every negative control inferred, because no extension has been driven', () => {
		for (const [slug, pkg] of entries) {
			if (pkg.tier === 'negative-control') expect(pkg.controlEvidence, slug).toBe('inferred');
		}
		// control: the check above is not vacuous while a negative control exists
		expect(entries.some(([, pkg]) => pkg.tier === 'negative-control')).toBe(true);
	});

	it('marks a digest unpinned in the generated module exactly when it is unknown', () => {
		for (const [slug, pkg] of Object.entries(GENERATED_JOOMLA_EXTENSIONS)) {
			for (const [version, row] of Object.entries(pkg.versions)) {
				expect(row.status === 'digest unpinned', `${slug} ${version}`).toBe(
					row.digest === 'unknown'
				);
			}
		}
	});

	it('marks no sha256 digest unpinned, so the marker follows the digest and not the entry', () => {
		const rendered = renderJoomlaExtensions({
			'demo-ext': {
				kind: 'plugin',
				tier: 'light',
				licence: 'GPL-2.0',
				why: 'a declaration made by this test',
				source: 'test',
				versions: {
					'1.0.0': {
						version_date: 'test',
						download_page: 'test',
						digest: `sha256:${'a'.repeat(64)}`,
						php: '8.3',
						joomla: 'test'
					}
				}
			}
		});
		expect(rendered).toContain('demo-ext');
		// the type header names 'digest unpinned' too, so the check reads only the rows
		expect(rendered.slice(rendered.indexOf('GENERATED_JOOMLA_EXTENSIONS'))).not.toContain(
			'digest unpinned'
		);
	});

	it('accepts an unknown digest and a negative control that says it is inferred', () => {
		expect(() => readJoomlaExtensionsConfig(write(base()))).not.toThrow();
		expect(() =>
			readJoomlaExtensionsConfig(
				write(
					base('plugin', 'negative-control', 'unknown', '    controlEvidence: inferred\n')
				)
			)
		).not.toThrow();
	});

	it('refuses a digest that is neither sha256 nor unknown', () => {
		expect(() => readJoomlaExtensionsConfig(write(base('plugin', 'light', 'md5:abc')))).toThrow(
			/neither sha256 nor unknown/
		);
	});

	it('refuses a tier outside the four names', () => {
		expect(() => readJoomlaExtensionsConfig(write(base('plugin', 'gold')))).toThrow(
			/not one of/
		);
	});

	it('refuses a kind outside component, plugin and template', () => {
		expect(() => readJoomlaExtensionsConfig(write(base('module')))).toThrow(
			/not component, plugin or template/
		);
	});

	it('refuses a negative control that does not say it is inferred', () => {
		expect(() => readJoomlaExtensionsConfig(write(base('plugin', 'negative-control')))).toThrow(
			/controlEvidence: inferred/
		);
	});
});

describe('the Joomla corpus registry', () => {
	const corpus = parse(readFileSync(join(ROOT, 'config', 'joomla-corpus.yml'), 'utf8')) as {
		rows: string[];
		repos: { id: string; sha: string; licence: string; assessment: string }[];
	};

	it('parses, with the 13 check names the Drupal and WordPress corpora share', () => {
		const drupal = parse(readFileSync(join(ROOT, 'config', 'corpus.yml'), 'utf8')) as {
			rows: string[];
		};
		expect(corpus.rows).toHaveLength(13);
		expect(corpus.rows).toEqual(drupal.rows);
		expect(corpus.repos.length).toBeGreaterThan(0);
	});

	it('pins every repository to a 40 hex commit or the literal unknown', () => {
		for (const repo of corpus.repos) {
			expect(repo.sha, repo.id).toMatch(/^([0-9a-f]{40}|unknown)$/);
		}
	});

	it('gives every repository a unique id, a licence and a pending assessment', () => {
		const ids = corpus.repos.map((repo) => repo.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const repo of corpus.repos) {
			expect(repo.licence, repo.id).toBeTruthy();
			expect(repo.assessment, repo.id).toBe('pending');
		}
	});
});
