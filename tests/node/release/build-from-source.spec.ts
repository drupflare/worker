import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	assertKnownSteps,
	LOCAL_STEPS,
	missingTools,
	planLocalBuild,
	resolveSiblings,
	siblingEnv,
	stepCms,
	stepSatisfied,
	TOOL_HINTS,
	type Cms,
	type LocalStep,
	type StepId,
	type ToolId
} from '../../../scripts/build/local.ts';
import { ORIGINS } from '../../../scripts/cdn/backup.ts';
import {
	devKeyBase,
	devLabel,
	payloadBaseUrl,
	readSums,
	releaseKeyBase
} from '../../../scripts/cdn/payload.ts';
import { devBranch, resolvePayloadSource } from '../../../scripts/hydrate/run.ts';
import { PREFILL_PATHS } from '../../../scripts/lift/prefill.ts';
import { readLock } from '../../../scripts/lock';
import { packVersionsHash } from '../../../scripts/pack/hash';
import { PAYLOAD_ASSETS, payloadName } from '../../../scripts/release/payload.ts';

/**
 * A clean checkout can build itself, and the ORDER is the product.
 *
 * The pipeline's failure mode is not a step that errors -- it is a step that succeeds against the
 * wrong inputs. `assets:drupal:core` runs under `PACK_INDEX=1` and takes its file set verbatim from
 * `assets/drupal/core.list.json`, which `assets:drupal:twig` writes; run in the other order it packs from a
 * stale list, or from none, and nothing reports it. So the ordering assertions here are the point and
 * the plumbing assertions are the support.
 *
 * Node lane: it reads package.json, the docs and `git ls-files` from disk.
 */

const ROOT = resolve(import.meta.dirname, '../../..');
const scratches: string[] = [];

afterAll(() => {
	for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), 'drupflare-build-plan-'));
	scratches.push(dir);
	return dir;
}

/**
 * Rewrites a file and stamps it a second into the future.
 *
 * `newerThan()` compares `mtimeMs` with `>=`, so two writes inside one filesystem tick compare
 * equal and the input reads as older than the output that was meant to be stale. On this machine the
 * clock always advanced between the two writes; on the runner it did not, and the assertion failed
 * as `expected true to be false`. The freshness being tested is "strictly newer", so it is stamped
 * rather than raced for.
 */
function rewriteNewer(root: string, path: string, contents: string): void {
	const target = join(root, path);
	writeFileSync(target, contents);
	const ahead = new Date(statSync(target).mtimeMs + 1000);
	utimesSync(target, ahead, ahead);
}

/** a tree in which every step reports itself already built, so the resume decision can be read */
/** the driver digest a finished build leaves in the row and in both generated constants */
const BAKED_DRIVER = '0123456789abcdef';

/** writes the two generated digest constants the container step reads off disk */
function bakeDigests(root: string, driver: string, container: string): void {
	mkdirSync(join(root, 'src/ops'), { recursive: true });
	writeFileSync(
		join(root, 'src/ops/driver-digest.ts'),
		`export const DRIVER_DIGEST = '${driver}';\n`
	);
	writeFileSync(
		join(root, 'src/ops/container-digest.ts'),
		`export const PACKED_CONTAINER_DIGEST: string = '${container}';\n`
	);
}

function satisfiedTree(): string {
	const root = scratch();
	const write = (path: string) => {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), 'x');
	};
	write('config/wordpress.lock.json');
	write('config/joomla.lock.json');
	for (const step of LOCAL_STEPS) for (const path of step.produces) write(path);
	// the rewrites land LAST, which is the order a finished build leaves them in: `core` repacks
	// after the bake, and `pack` runs after that. Writing them in table order would model a tree
	// where the repack never happened
	for (const step of LOCAL_STEPS) {
		for (const path of step.refreshes ?? []) write(path);
	}
	for (const step of LOCAL_STEPS) {
		if (step.freshAgainst && !step.refreshes) for (const path of step.produces) write(path);
	}
	// the two steps whose completion is not a path of their own
	for (const name of ['drupflare', 'rom', 'stream-http']) {
		mkdirSync(join(root, '.siblings', name), { recursive: true });
	}
	// the tree step is satisfied by the VERSION rather than by the file existing, so the stub has to
	// carry one -- a tree at the wrong version is exactly the case that used to skip silently
	writeFileSync(
		join(root, 'drupal-src/core/lib/Drupal.php'),
		`<?php\nclass Drupal { const VERSION = '${readLock().core}'; }\n`
	);
	// `assets/drupal/site.sqlite` is RESTORED rather than produced, so no step names it and the loop
	// above cannot write it. A complete tree has it, and the `container` step is satisfied by the
	// container key inside it rather than by its presence
	write('assets/drupal/site.sqlite');
	// the RUNTIME shape, not just the hash: the container step is satisfied by a row a site can read,
	// and a natively baked one carries the right hash against `Darwin` and a build-machine path
	writeFileSync(
		join(root, 'assets/drupal/site.sqlite'),
		`service_container:prod:${packVersionsHash()}::Linux:` +
			'a:1:{i:0;s:34:"/drupal/sites/default/services.yml";}' +
			BAKED_DRIVER
	);
	bakeDigests(root, BAKED_DRIVER, BAKED_DRIVER);
	const renderer = join(root, 'drupal-src/core/lib/Drupal/Core/Render/Renderer.php');
	mkdirSync(dirname(renderer), { recursive: true });
	writeFileSync(renderer, 'new \\PhpWasmSyncFiber(');
	writeFileSync(
		join(root, 'drupal-src/sites/default/settings.php'),
		"$settings['php_storage']['twig']['class'] = 'x';"
	);
	// the boot image step is satisfied by indexes naming the interpreter on disk, not by presence
	publishBootImages(root, 'tuned interpreter');
	return root;
}

/** writes a tuned interpreter and boot image indexes that name it */
function publishBootImages(root: string, wasm: string): void {
	writeFileSync(join(root, '.interp/php8.5.unified.wasm'), wasm);
	const interpreter = createHash('sha256').update(wasm).digest('hex');
	for (const variant of ['pack', 'claimed']) {
		mkdirSync(join(root, `assets/bootimage/${variant}`), { recursive: true });
		writeFileSync(
			join(root, `assets/bootimage/${variant}/index.json`),
			JSON.stringify({ interpreter })
		);
	}
}

/** every path the pipeline produces, mapped to the step that produces it */
function producers(): Map<string, StepId> {
	const out = new Map<string, StepId>();
	for (const step of LOCAL_STEPS) {
		for (const path of step.produces) out.set(path, step.id);
	}
	return out;
}

/** paths committed to git, which a step may take as an input without any step producing them */
function tracked(): Set<string> {
	return new Set(
		execFileSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' }).trim().split('\n')
	);
}

describe('the pipeline order, which is what a from-source build gets wrong', () => {
	it('produces every input before the step that reads it', () => {
		const made = new Set<string>();
		const trackedPaths = tracked();
		const violations: string[] = [];

		for (const step of LOCAL_STEPS) {
			for (const input of step.inputs ?? []) {
				if (!made.has(input) && !trackedPaths.has(input)) {
					violations.push(`${step.id} reads ${input}, which nothing before it produces`);
				}
			}
			for (const path of step.produces) made.add(path);
		}
		expect(violations).toEqual([]);
	});

	it('keeps the five orderings whose failure is silent', () => {
		const at = (id: StepId) => LOCAL_STEPS.findIndex((s) => s.id === id);
		// the installer writes the settings.php the patch appends to
		expect(at('site')).toBeLessThan(at('patch'));
		// the bake boots a kernel that must already resolve PhpWasmSyncFiber and read the storage pin
		expect(at('patch')).toBeLessThan(at('twig'));
		// bake/twig.php builds core.list.json out of an EXISTING core.json, so one has to exist first
		expect(at('bootstrap')).toBeLessThan(at('twig'));
		// assets:drupal:twig writes core.list.json, which PACK_INDEX=1 assets:drupal:core takes verbatim
		expect(at('twig')).toBeLessThan(at('core'));
		// pack/perfile reuses core.json rather than re-globbing the tree
		expect(at('core')).toBeLessThan(at('pack'));
	});

	it('names one producer per artifact, and declares the one rewrite', () => {
		const seen = new Map<string, StepId>();
		const duplicated: string[] = [];
		for (const step of LOCAL_STEPS) {
			for (const path of step.produces) {
				const first = seen.get(path);
				if (first) duplicated.push(`${path}: ${first} and ${step.id}`);
				seen.set(path, step.id);
			}
		}
		expect(duplicated).toEqual([]);

		// a rewrite is legal and must be declared, and must name a path something else produces
		for (const step of LOCAL_STEPS) {
			for (const path of step.refreshes ?? []) {
				expect(
					seen.get(path),
					`${step.id} refreshes ${path}, which no step produces`
				).toBeDefined();
			}
		}
		expect(LOCAL_STEPS.filter((s) => s.refreshes).map((s) => s.id)).toEqual(['core']);
	});

	it('cannot skip a rewrite just because the earlier step left the file there', () => {
		// core.json exists straight after the bootstrap, so presence alone would skip the list-driven
		// repack and ship a pack missing every template the bake just compiled
		const root = satisfiedTree();
		const core = LOCAL_STEPS.find((s) => s.id === 'core') as LocalStep;
		expect(core.freshAgainst, 'a rewrite needs a freshness key, not a presence key').toBe(
			'assets/drupal/core.list.json'
		);
		expect(stepSatisfied(root, core)).toBe(true);

		rewriteNewer(root, 'assets/drupal/core.list.json', 'a newer bake');
		expect(stepSatisfied(root, core)).toBe(false);
	});

	it('repacks the per-file pack when the index it was built from moves', () => {
		const root = satisfiedTree();
		const pack = LOCAL_STEPS.find((s) => s.id === 'pack') as LocalStep;
		expect(stepSatisfied(root, pack)).toBe(true);
		rewriteNewer(root, 'assets/drupal/core.json', 'a newer index');
		expect(stepSatisfied(root, pack)).toBe(false);
	});

	it('writes only inside the checkout', () => {
		const outside = LOCAL_STEPS.flatMap((s) => [
			...s.produces,
			...(s.refreshes ?? []),
			...(s.inputs ?? [])
		]).filter((p) => p.startsWith('/') || p.split('/').includes('..'));
		expect(outside).toEqual([]);
	});

	it('gives every step a way to report itself done', () => {
		// a step with none of the three is never skippable, so a re-run repeats it forever
		const unresumable = LOCAL_STEPS.filter(
			(s) => s.produces.length === 0 && !s.satisfied && !(s.refreshes ?? []).length
		);
		expect(unresumable.map((s) => s.id)).toEqual([]);
	});
});

describe('the tracked inputs a from-source build depends on', () => {
	it('still tracks assets/drupal/site.sqlite, which nothing regenerates', () => {
		// the whole source route rests on this: it is the one asset under assets/ that is committed,
		// and `sql` and `twig` both read it. If it stopped being tracked, a clean clone could not build
		expect(tracked().has('assets/drupal/site.sqlite')).toBe(true);
	});

	it('runs the container step against a natively baked row, hash or no hash', () => {
		// THE HASH ALONE MATCHED AND THE ROW WAS STILL WRONG. `install-site-db.php` bakes on the build
		// machine, so a freshly built database carries the right VERSIONS_HASH against `Darwin` and an
		// absolute `sites/build` path. The predicate compared the hash, matched, and skipped -- which
		// is how the 11.4.6 refresh produced a container the runtime cannot read.
		const root = satisfiedTree();
		const sqlite = join(root, 'assets/drupal/site.sqlite');
		const native =
			`service_container:prod:${packVersionsHash()}::Darwin:` +
			'a:1:{i:0;s:75:"/Users/someone/worker/drupal-src/sites/build/services.yml";}';
		writeFileSync(sqlite, native);
		expect(
			planLocalBuild(root).find((p) => p.step.id === 'container')?.run,
			'a natively baked row must not satisfy the container step'
		).toBe(true);
	});

	it('reads it from the three steps that need it and from no others', () => {
		// `container` joined `twig` and `sql` on 2026-09-09: it rekeys the packed `cache_container`
		// row to the hash the pack carries, so it reads the database and writes it back
		const readers = LOCAL_STEPS.filter((s) =>
			(s.inputs ?? []).includes('assets/drupal/site.sqlite')
		).map((s) => s.id);
		expect(readers).toEqual(['twig', 'container', 'sql']);
	});
});

describe('planning is pure, so the resume decision is one testable function', () => {
	it('runs every step against a tree with nothing on disk', () => {
		const planned = planLocalBuild(scratch());
		expect(planned.every((p) => p.run)).toBe(true);
		expect(planned.map((p) => p.step.id)).toEqual(LOCAL_STEPS.map((s) => s.id));
	});

	it('builds one CMS and the shared steps under --cms', () => {
		const running = (cms: Cms[]) =>
			planLocalBuild(scratch(), { cms })
				.filter((p) => p.run)
				.map((p) => p.step.id);
		expect(running(['wordpress'])).toEqual(['interpreter', 'frame', 'siblings', 'wordpress']);
		expect(running(['drupal'])).toEqual(
			LOCAL_STEPS.map((s) => s.id).filter((id) => id !== 'wordpress' && id !== 'joomla')
		);
	});

	it('skips every step but the three that always run against a tree that already has the artifacts', () => {
		const planned = planLocalBuild(satisfiedTree());
		const running = planned.filter((p) => p.run).map((p) => p.step.id);
		// the driver pack always runs: assets/driver.json is tracked, so it is on disk before a sibling
		// has been read, and the digest every later step compares comes from packing it. The mount
		// writes the same modules into the tree, which a cached tree would otherwise keep stale. The
		// pin always runs too, for the same reason: a restored pack must be pinned to what is on disk
		expect(running, JSON.stringify(planned.map((p) => [p.step.id, p.reason]))).toEqual([
			'driver',
			'mount',
			'pin'
		]);
	});

	it('pins the pack on disk on every build, so a pack restored from cache is not refused by a stale pin', () => {
		const pin = LOCAL_STEPS.find((s) => s.id === 'pin');
		const pack = LOCAL_STEPS.find((s) => s.id === 'pack') as LocalStep;
		expect(pin?.alwaysRun, 'a tracked pin is only right if it is rewritten every build').toBe(
			true
		);
		expect(pin?.commands(ROOT)).toEqual([['bun', 'run', 'gen:core-pack']]);
		expect(pack.commands(ROOT).flat()).not.toContain('gen:core-pack');
		const planned = planLocalBuild(satisfiedTree(), {});
		expect(planned.find((p) => p.step.id === 'pin')?.run).toBe(true);
	});

	it('reruns every step after the tree when the tree is at another version than the lock', () => {
		const root = satisfiedTree();
		writeFileSync(
			join(root, 'drupal-src/core/lib/Drupal.php'),
			"<?php\nclass Drupal { const VERSION = '0.0.1'; }\n"
		);
		const planned = planLocalBuild(root);
		const at = planned.findIndex((p) => p.step.id === 'tree');
		expect(planned[at]?.run).toBe(true);
		// the pack, the twig bake and the database were all built from the tree that is going away,
		// and their outputs are on disk, so presence alone would have skipped them
		for (const p of planned.slice(at + 1).filter((p) => stepCms(p.step.id) === 'drupal')) {
			expect(p.run, `${p.step.id}: ${p.reason}`).toBe(true);
		}
		const before = planned.slice(0, at).filter((p) => p.step.id !== 'driver');
		expect(before.every((p) => !p.run)).toBe(true);
	});

	it('leaves a step the caller excluded alone even when the tree is replaced', () => {
		const root = satisfiedTree();
		writeFileSync(
			join(root, 'drupal-src/core/lib/Drupal.php'),
			"<?php\nclass Drupal { const VERSION = '0.0.1'; }\n"
		);
		const planned = planLocalBuild(root, { skip: ['prefill'] });
		expect(planned.find((p) => p.step.id === 'prefill')?.run).toBe(false);
		expect(planned.find((p) => p.step.id === 'pack')?.run).toBe(true);
	});

	it('rebakes the boot images when the interpreter moved, whatever the images on disk say', () => {
		// `BOOT_IMAGE` is on by default and an image keyed to another interpreter boots every site
		// plain without a word, so presence cannot be the key
		const root = satisfiedTree();
		writeFileSync(join(root, '.interp/php8.5.unified.wasm'), 'another interpreter');
		const planned = planLocalBuild(root);
		expect(planned.find((p) => p.step.id === 'bootimage')?.run).toBe(true);
		publishBootImages(root, 'another interpreter');
		expect(planLocalBuild(root).find((p) => p.step.id === 'bootimage')?.run).toBe(false);
	});

	it('rebakes the boot images when the php fragments changed after the bake', () => {
		// the fragments are in the image context, so a newer generated asset file leaves the image refused
		const root = satisfiedTree();
		const fragments = join(root, 'src/site/generated/assets.ts');
		mkdirSync(join(root, 'src/site/generated'), { recursive: true });
		writeFileSync(fragments, 'export const X = 1;');
		const later = new Date(Date.now() + 60_000);
		utimesSync(fragments, later, later);
		expect(planLocalBuild(root).find((p) => p.step.id === 'bootimage')?.run).toBe(true);
		const after = new Date(later.getTime() + 1_000);
		for (const variant of ['pack', 'claimed'])
			utimesSync(join(root, `assets/bootimage/${variant}/index.json`), after, after);
		expect(planLocalBuild(root).find((p) => p.step.id === 'bootimage')?.run).toBe(false);
	});

	it('still verifies the driver pack by its output after running it every time', () => {
		const driver = LOCAL_STEPS.find((s) => s.id === 'driver');
		expect(driver?.alwaysRun).toBe(true);
		expect(stepSatisfied(satisfiedTree(), driver!)).toBe(true);
		expect(stepSatisfied(scratch(), driver!)).toBe(false);
	});

	it('writes the driver modules into the tree on every build, so a cached tree cannot hold stale copies', () => {
		const mount = LOCAL_STEPS.find((s) => s.id === 'mount');
		expect(mount?.alwaysRun).toBe(true);
		// still verified by its output after it runs
		expect(stepSatisfied(satisfiedTree(), mount!)).toBe(true);
		expect(stepSatisfied(scratch(), mount!)).toBe(false);
		const planned = planLocalBuild(satisfiedTree(), {});
		expect(planned.find((p) => p.step.id === 'mount')?.run).toBe(true);
	});

	it('bakes the container again when the driver moved and the composer hash did not', () => {
		const root = satisfiedTree();
		bakeDigests(root, 'fedcba9876543210', BAKED_DRIVER);
		const container = planLocalBuild(root).find((p) => p.step.id === 'container');
		expect(container?.run).toBe(true);
	});

	it('bakes the container again when the row never recorded the driver it claims', () => {
		const root = satisfiedTree();
		writeFileSync(
			join(root, 'assets/drupal/site.sqlite'),
			`service_container:prod:${packVersionsHash()}::Linux:` +
				'a:1:{i:0;s:34:"/drupal/sites/default/services.yml";}'
		);
		const container = planLocalBuild(root).find((p) => p.step.id === 'container');
		expect(container?.run).toBe(true);
	});

	it('runs a step whose directory exists and is empty', () => {
		// a half-finished pack leaves the directory behind, and an empty chunk set deploys a site
		// with no database rather than failing
		const root = satisfiedTree();
		rmSync(join(root, 'assets/drupal-sql/manifest.json'));
		const sql = planLocalBuild(root).find((p) => p.step.id === 'sql');
		expect(sql?.run).toBe(true);
	});

	it('rebuilds everything under --force', () => {
		const planned = planLocalBuild(satisfiedTree(), { force: true });
		expect(planned.every((p) => p.run)).toBe(true);
		expect(planned.every((p) => p.reason === 'forced')).toBe(true);
	});

	it('honours --only and --skip', () => {
		const root = scratch();
		expect(
			planLocalBuild(root, { only: ['twig', 'core'] })
				.filter((p) => p.run)
				.map((p) => p.step.id)
		).toEqual(['twig', 'core']);
		expect(
			planLocalBuild(root, { skip: ['frame'] })
				.filter((p) => !p.run)
				.map((p) => p.step.id)
		).toEqual(['frame']);
	});

	it('refuses a step name that does not exist rather than silently doing nothing', () => {
		expect(() => assertKnownSteps(['twig', 'twigg'])).toThrow(/no such step: twigg/);
		expect(() => assertKnownSteps(LOCAL_STEPS.map((s) => s.id))).not.toThrow();
	});

	it('reports a step satisfied only when every one of its outputs is there', () => {
		const root = satisfiedTree();
		const pack = LOCAL_STEPS.find((s) => s.id === 'pack') as LocalStep;
		expect(stepSatisfied(root, pack)).toBe(true);
		rmSync(join(root, 'assets/drupal-pf/core.pf.bin'));
		expect(stepSatisfied(root, pack)).toBe(false);
	});

	it('owes the patch step while the InputRequired function static is still there', () => {
		const root = satisfiedTree();
		const patch = LOCAL_STEPS.find((s) => s.id === 'patch') as LocalStep;
		const file = join(
			root,
			'drupal-src/core/modules/views/src/Plugin/views/exposed_form/InputRequired.php'
		);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, '    static $cache = NULL;\n');
		expect(stepSatisfied(root, patch)).toBe(false);
		writeFileSync(file, '    $cache = NULL;\n');
		expect(stepSatisfied(root, patch)).toBe(true);
	});

	it('names one producer per artifact, counting a rewrite as its own step', () => {
		const core = LOCAL_STEPS.find((s) => s.id === 'core') as LocalStep;
		expect(core.produces, 'a rewrite declares refreshes, never produces').toEqual([]);
	});
});

describe('the preflight names what is missing before minutes are spent', () => {
	const absent =
		(...missing: ToolId[]) =>
		(tool: ToolId) =>
			!missing.includes(tool);

	it('reports a tool only when a step that will run needs it', () => {
		// a machine missing one tool still builds everything that does not need it, and demanding it
		// on a run that skips the step is how a preflight teaches people to ignore it
		const planned = planLocalBuild(scratch(), { skip: ['frame'] });
		expect(missingTools(planned, absent('zstd'))).toEqual([]);
	});

	it('names the steps blocked by each missing tool', () => {
		const planned = planLocalBuild(scratch());
		const [git] = missingTools(planned, absent('git'));
		expect(git?.tool).toBe('git');
		expect(git?.steps.length).toBeGreaterThan(0);
		expect(git?.hint).toBe(TOOL_HINTS.git);
	});

	it('needs no Docker for any step', () => {
		// the wasm zstd decoder was the build's ONLY Docker dependency and the brotli frame retired
		// it: `node:zlib` inflates on the edge, so nothing has to be compiled to read the frame
		const planned = planLocalBuild(scratch());
		expect(missingTools(planned, absent('docker'))).toEqual([]);
		expect(LOCAL_STEPS.flatMap((s) => s.tools)).not.toContain('docker');
	});

	it('carries a hint for every tool any step names', () => {
		const named = new Set(LOCAL_STEPS.flatMap((s) => s.tools));
		expect([...named].filter((t) => !TOOL_HINTS[t])).toEqual([]);
	});

	it('leaves a fallback out of the preflight, so it stays a fallback', () => {
		// the interpreter falls back from the CDN to phasm's artifacts; demanding the fallback's
		// requirements up front would make them requirements
		const withFallback = LOCAL_STEPS.filter((s) => s.fallback);
		expect(withFallback.map((s) => s.id)).toEqual(['interpreter']);
		const planned = planLocalBuild(scratch(), { only: ['interpreter'] });
		const wanted = new Set(missingTools(planned, () => false).map((m) => m.tool));
		for (const tool of withFallback[0]!.fallback!.tools) {
			// only tools the PRIMARY path also needs may appear
			if (!withFallback[0]!.tools.includes(tool)) expect(wanted.has(tool)).toBe(false);
		}
	});
});

describe('the sibling checkouts the driver pack is built from', () => {
	it('prefers an explicit environment setting over anything on disk', () => {
		const root = scratch();
		const resolved = resolveSiblings(root, { ROM_SRC: '/somewhere/rom' });
		expect(resolved.find((s) => s.name === 'rom')).toMatchObject({
			via: 'env',
			value: '/somewhere/rom'
		});
	});

	it('prefers the developer layout over a private clone', () => {
		const parent = scratch();
		const root = join(parent, 'worker');
		mkdirSync(root);
		mkdirSync(join(parent, 'rom'));
		mkdirSync(join(root, '.siblings/rom'), { recursive: true });
		const rom = resolveSiblings(root, {}).find((s) => s.name === 'rom');
		expect(rom?.via, 'a clone of master must not shadow the tree being edited').toBe('sibling');
		expect(rom?.path).toBe(join(parent, 'rom'));
	});

	it('falls back to a clone target it will create, and reports it absent', () => {
		const root = scratch();
		const rom = resolveSiblings(root, {}).find((s) => s.name === 'rom');
		expect(rom).toMatchObject({ via: 'vendored', present: false });
		expect(rom?.path).toBe(join(root, '.siblings/rom'));
	});

	it('mounts stream-http from its src/, which is what gen/driver-assets reads', () => {
		const root = scratch();
		const http = resolveSiblings(root, {}).find((s) => s.name === 'stream-http');
		expect(http?.value).toMatch(/\/stream-http\/src$/);
	});

	it('does not double the suffix when the override already carries it', () => {
		const env = { STREAM_HTTP_SRC: '.siblings/stream-http/src' };
		expect(siblingEnv(scratch(), env).STREAM_HTTP_SRC).toBe('.siblings/stream-http/src');
	});

	it('sets exactly the three variables gen/driver-assets.ts reads', () => {
		const source = readFileSync(join(ROOT, 'scripts/gen/driver-assets.ts'), 'utf8');
		for (const name of Object.keys(siblingEnv(scratch(), {}))) {
			expect(source, `gen/driver-assets.ts never reads ${name}`).toContain(name);
		}
	});

	it('clones only the siblings that are not already there', () => {
		const root = scratch();
		mkdirSync(join(root, '.siblings/rom'), { recursive: true });
		const siblings = LOCAL_STEPS.find((s) => s.id === 'siblings') as LocalStep;
		const cloning = siblings.commands(root).map((c) => c.join(' '));
		expect(cloning).toHaveLength(2);
		expect(cloning.join(' ')).not.toContain('/rom.git');
	});
});

describe('a source-built tree carries everything the payload does', () => {
	it('produces every asset the payload ships', () => {
		// the gap this closes: prefill.json was the one payload artifact with no local producer, on
		// the reasoning that it needs the runtime. It does -- but a local `wrangler dev` IS the
		// runtime, so "needs a deploy" was never true
		const produced = LOCAL_STEPS.flatMap((s) => [...s.produces, ...(s.refreshes ?? [])]);
		const unproduced = PAYLOAD_ASSETS.filter((asset) =>
			// an OPTIONAL entry has no representative file by definition: `assets/themes` is empty on
			// a checkout with no contrib theme, and demanding one there is what broke `build:local`
			asset.optional
				? false
				: // a TRACKED entry is in git, so a source build already has it. The exemption is
					// checked below rather than trusted, because a flag that only has to be
					// declared is a way to wave through a missing build step
					asset.tracked
					? false
					: // a payload DIRECTORY entry is covered by a step producing anything inside it: `sql`
						// names `drupal-sql/manifest.json`, because a directory that exists and is empty
						// is not built
						asset.dir
						? !produced.some((p) => p.startsWith(`${asset.path}/`))
						: !produced.includes(asset.path)
		).map((a) => a.path);
		expect(unproduced, 'the payload ships an artifact nothing here builds').toEqual([]);
	});

	it('only lets a TRACKED asset skip having a producer, and checks it is tracked', () => {
		const tracked = PAYLOAD_ASSETS.filter((a) => a.tracked);
		expect(tracked.length, 'nothing claims the exemption').toBeGreaterThan(0);
		for (const asset of tracked) {
			// it exists, and git is NOT excluding it. `ls-files` would be the stronger check and
			// cannot be used: it answers no for a file that is staged for its first commit, so the
			// gate would go red on the commit that introduces one. Not-ignored is the property
			// that matters anyway -- the hazard is a flag on a path `.gitignore` withholds, which
			// is how a payload would ship short while every list agreed
			expect(existsSync(join(ROOT, asset.path)), `${asset.path} does not exist`).toBe(true);
			// `check-ignore` exits 1 when the path is NOT ignored, so the STATUS is the answer and
			// a thrower would report the passing case as a failure
			const probe = spawnSync('git', ['check-ignore', '--no-index', asset.path], {
				cwd: ROOT,
				encoding: 'utf8'
			});
			expect(probe.status, `${asset.path} is gitignored, so no clone will carry it`).not.toBe(
				0
			);
		}
	});

	it('marks only the port-binding step optional', () => {
		// optional is a real escape hatch and a tempting one; anything else claiming it would be a
		// step quietly allowed to fail
		expect(LOCAL_STEPS.filter((s) => s.optional).map((s) => s.id)).toEqual(['prefill']);
	});

	it('lifts the same five paths the shipped prefill.json carries', () => {
		// a bake of two paths would deploy a site where three pages miss on their first request, and
		// nothing would report it: a miss renders correctly, just slowly
		expect(PREFILL_PATHS).toEqual([
			'/',
			'/node',
			'/user/login',
			'/user/password',
			'/filter/tips'
		]);
	});

	it('waits for everything a render needs before booting the runtime', () => {
		// the prefill step renders through the real worker, so a missing pack or an unmigrated
		// chunk set comes back as a 202 retried twelve times rather than as a named missing input
		const prefill = LOCAL_STEPS.find((s) => s.id === 'prefill') as LocalStep;
		const at = (id: StepId) => LOCAL_STEPS.findIndex((s) => s.id === id);
		expect(at('prefill')).toBe(LOCAL_STEPS.length - 1);
		for (const needed of [
			'assets/driver.json',
			'assets/drupal-pf/core.pf.bin',
			'assets/drupal-sql/manifest.json'
		]) {
			expect(prefill.inputs).toContain(needed);
		}
	});
});

describe('hydrate picks between the payload and the source route', () => {
	const yes = async () => true;
	const no = async () => false;

	it('takes an explicit --from over everything else', async () => {
		const root = scratch();
		const given = join(root, 'handed-over.tar.gz');
		writeFileSync(given, 'x');
		mkdirSync(join(root, 'dist'), { recursive: true });
		writeFileSync(join(root, 'dist', payloadName('1.0.0')), 'x');

		expect(await resolvePayloadSource(root, 'v1.0.0', given, yes)).toEqual({
			kind: 'given',
			path: given
		});
	});

	it('refuses a --from that does not exist rather than falling through to the network', async () => {
		await expect(
			resolvePayloadSource(scratch(), 'v1.0.0', '/no/such.tar.gz', yes)
		).rejects.toThrow(/does not exist/);
	});

	it('takes a local dist/ tarball over a published release', async () => {
		// this is what `bun run release:payload` just built; re-downloading a release to test the
		// build that produced it would test the wrong bytes
		const root = scratch();
		mkdirSync(join(root, 'dist'), { recursive: true });
		const local = join(root, 'dist', payloadName('1.0.0'));
		writeFileSync(local, 'x');
		expect(await resolvePayloadSource(root, 'v1.0.0', undefined, yes)).toEqual({
			kind: 'dist',
			path: local
		});
	});

	it('probes for the release asset rather than trusting a tag', async () => {
		// a shallow clone has no tags, and a tag says nothing about whether the asset was attached
		const source = await resolvePayloadSource(scratch(), 'v1.0.0', undefined, yes);
		expect(source.kind).toBe('release');
		expect(source).toMatchObject({ tag: 'v1.0.0' });
	});

	it('reports no payload, with the reason, when nothing answers', async () => {
		const source = await resolvePayloadSource(scratch(), 'v9.9.9', undefined, no);
		expect(source.kind).toBe('none');
		expect(source).toMatchObject({ reason: expect.stringContaining('v9.9.9') });
	});

	/**
	 * The ordering is the whole point of the CDN work, so each rung is driven by a probe that
	 * answers for exactly one host. `yes` cannot test an order: it stops at the first candidate.
	 */
	describe('which host answers, in order', () => {
		/** a probe that admits only URLs containing `allow`, so one rung is reachable at a time */
		const only = (allow: string) => async (url: string) => url.includes(allow);

		it('prefers the CDN over the release, because the release body is what hung a build', async () => {
			const source = await resolvePayloadSource(scratch(), 'v1.0.0', undefined, yes);
			expect(source).toMatchObject({ kind: 'release', via: 'cdn' });
			expect((source as { base: string }).base).toBe(
				payloadBaseUrl(ORIGINS[0]!, releaseKeyBase('v1.0.0'))
			);
		});

		it('probes SHA256SUMS rather than a tarball name, which is what lets dev resolve', async () => {
			const seen: string[] = [];
			await resolvePayloadSource(scratch(), 'v1.0.0', undefined, async (url) => {
				seen.push(url);
				return false;
			});
			expect(seen.length).toBeGreaterThan(0);
			expect(seen.every((u) => u.endsWith('/SHA256SUMS'))).toBe(true);
		});

		it('falls back to the GitHub release when the CDN does not answer', async () => {
			const source = await resolvePayloadSource(
				scratch(),
				'v1.0.0',
				undefined,
				only('github.com')
			);
			expect(source).toMatchObject({ kind: 'release', via: 'github' });
		});

		it('takes the branch dev line only when no release answers anywhere', async () => {
			const source = await resolvePayloadSource(
				scratch(),
				'v1.0.0',
				undefined,
				only(`/${devKeyBase('master')}/`)
			);
			expect(source).toMatchObject({ kind: 'release', via: 'cdn-dev' });
			expect((source as { base: string }).base).toContain('dev-master');
		});

		it('never lets the dev line displace a release that does answer', async () => {
			// both would answer; the release has to win, or a cut version silently serves a tip
			const source = await resolvePayloadSource(scratch(), 'v1.0.0', undefined, yes);
			expect((source as { via: string }).via).not.toBe('cdn-dev');
		});

		describe('an explicit dev line', () => {
			it('asks only for that branch, so a release of the previous version cannot answer', async () => {
				const seen: string[] = [];
				const source = await resolvePayloadSource(
					scratch(),
					'v1.0.0',
					undefined,
					async (url) => {
						seen.push(url);
						return true;
					},
					'master'
				);
				expect(source).toMatchObject({ kind: 'release', via: 'cdn-dev' });
				expect(seen.every((u) => u.includes('/dev-master/'))).toBe(true);
			});

			it('outranks a local dist tarball, which is a build of some other commit', async () => {
				const root = scratch();
				mkdirSync(join(root, 'dist'), { recursive: true });
				writeFileSync(join(root, 'dist', payloadName('1.0.0')), 'x');
				const source = await resolvePayloadSource(root, 'v1.0.0', undefined, yes, 'master');
				expect(source.kind).toBe('release');
			});

			it('names the line when nothing answers there', async () => {
				const source = await resolvePayloadSource(
					scratch(),
					'v1.0.0',
					undefined,
					no,
					'feat/x'
				);
				expect(source).toMatchObject({
					kind: 'none',
					reason: expect.stringContaining('dev-feat-x')
				});
			});

			it('reads the branch off the flag, and the checkout when the flag is bare', () => {
				process.env['DRUPFLARE_DEV_BRANCH'] = 'feat/own';
				try {
					expect(devBranch(['--dev=master'], scratch())).toBe('master');
					expect(devBranch(['--dev'], scratch())).toBe('feat/own');
					expect(devBranch(['--dev='], scratch())).toBe('feat/own');
					expect(devBranch(['--force'], scratch())).toBeUndefined();
				} finally {
					delete process.env['DRUPFLARE_DEV_BRANCH'];
				}
			});
		});

		it('asks for the checkout branch before master, so a feature branch gets its own', async () => {
			const seen: string[] = [];
			process.env['DRUPFLARE_DEV_BRANCH'] = 'feat/thing';
			try {
				await resolvePayloadSource(scratch(), 'v1.0.0', undefined, async (url) => {
					seen.push(url);
					return false;
				});
			} finally {
				delete process.env['DRUPFLARE_DEV_BRANCH'];
			}
			const feat = seen.findIndex((u) => u.includes('dev-feat-thing'));
			const master = seen.findIndex((u) => u.includes('dev-master'));
			expect(feat).toBeGreaterThanOrEqual(0);
			expect(master).toBeGreaterThan(feat);
		});
	});

	describe('the keys both the workflows and the resolver derive', () => {
		it('flattens a slash, so feat/x is one prefix rather than a nested one', () => {
			expect(devLabel('feat/x')).toBe('dev-feat-x');
			expect(devLabel('refs/heads/master')).toBe('dev-master');
			expect(devKeyBase('master')).toBe('payloads/dev-master');
			expect(releaseKeyBase('1.0.0')).toBe('payloads/v1.0.0');
			expect(releaseKeyBase('v1.0.0')).toBe('payloads/v1.0.0');
		});

		it('reads the tarball name back out of SHA256SUMS', () => {
			const digest = 'a'.repeat(64);
			expect(readSums(`${digest}  drupflare-worker-1.2.3.tar.gz\n`)).toEqual({
				sha256: digest,
				name: 'drupflare-worker-1.2.3.tar.gz'
			});
		});

		it('refuses a SHA256SUMS that names no tarball rather than downloading a guess', () => {
			expect(() => readSums('')).toThrow(/empty/);
			expect(() => readSums('not-a-digest  x.tar.gz')).toThrow(/sha256/);
			expect(() => readSums(`${'a'.repeat(64)}  ../../etc/passwd`)).toThrow(
				/names no tarball/
			);
		});
	});
});

describe('refresh rebuilds everything downstream of the database', () => {
	/**
	 * `assertKnownSteps` refuses an id that does not exist, so a TYPO in the list is loud. A step
	 * left OUT is silent, and the one that matters most is the one that was: a core bump repacks,
	 * which moves `VERSIONS_HASH`, and without `container` the packed `cache_container` row is left
	 * keyed to the old dependency set for every site the release then provisions.
	 */
	const onlyList = (): StepId[] => {
		const src = readFileSync(join(ROOT, 'scripts/refresh.ts'), 'utf8');
		const match = /--only=([a-z,]+)/.exec(src);
		expect(match, 'scripts/refresh.ts no longer passes --only').toBeTruthy();
		return (match?.[1] ?? '').split(',') as StepId[];
	};

	it('names only real steps, in pipeline order', () => {
		const only = onlyList();
		expect(() => assertKnownSteps(only)).not.toThrow();
		const at = (id: StepId) => LOCAL_STEPS.findIndex((s) => s.id === id);
		const positions = only.map(at);
		expect(positions, `${only.join(',')} is not in pipeline order`).toEqual(
			[...positions].sort((a, b) => a - b)
		);
	});

	it('includes every step after the pack, which is what a repack invalidates', () => {
		const only = new Set(onlyList());
		const packAt = LOCAL_STEPS.findIndex((s) => s.id === 'pack');
		const after = LOCAL_STEPS.slice(packAt + 1)
			.map((s) => s.id)
			// the prefill boots the whole worker and refresh leaves it to a later build
			.filter((id) => id !== 'prefill' && stepCms(id) === 'drupal');
		const missing = after.filter((id) => !only.has(id));
		expect(missing, 'a repack invalidates these and refresh would not rebuild them').toEqual(
			[]
		);
	});
});

describe('the commands the docs and package.json promise', () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		scripts: Record<string, string>;
	};

	it('wires the source route under its own name', () => {
		expect(pkg.scripts['build:local']).toContain('build/local.ts');
		expect(pkg.scripts['build:plan']).toContain('--dry-run');
	});

	it('keeps `build` on the payload route, which is what the deploy button runs', () => {
		// build:local needs Docker, PHP and composer; Workers Builds has none of them
		expect(pkg.scripts.build).toBe('bun run hydrate');
		expect(pkg.scripts.build).not.toContain('build:local');
	});

	it('runs every step through a script package.json actually declares', () => {
		const declared = new Set(Object.keys(pkg.scripts));
		const missing: string[] = [];
		for (const step of LOCAL_STEPS) {
			for (const command of [...step.commands(ROOT), ...(step.fallback?.commands ?? [])]) {
				if (
					command[0] === 'bun' &&
					command[1] === 'run' &&
					!declared.has(command[2] ?? '')
				) {
					missing.push(`${step.id}: bun run ${command[2]}`);
				}
				if (command[0] === 'bun' && command[1]?.startsWith('scripts/')) {
					if (!existsSync(join(ROOT, command[1])))
						missing.push(`${step.id}: ${command[1]}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	it('documents every step in docs/getting-started/building-from-source/', () => {
		// the doc is the reason someone can follow this by hand, so a step it does not name is a step
		// nobody can run without reading the source
		const folder = join(ROOT, 'docs/getting-started/building-from-source');
		const doc = readdirSync(folder)
			.filter((file) => file.endsWith('.md'))
			.map((file) => readFileSync(join(folder, file), 'utf8'))
			.join('\n');
		const undocumented = LOCAL_STEPS.filter((s) => !doc.includes(`\`${s.id}\``)).map(
			(s) => s.id
		);
		expect(undocumented).toEqual([]);
	});

	it('names both routes on the build page and links it from the README', () => {
		const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
		const page = readFileSync(
			join(ROOT, 'docs/getting-started/building-from-source/index.md'),
			'utf8'
		);
		expect(readme).toContain('docs/getting-started/building-from-source/index.md');
		expect(page).toContain('bun run hydrate');
		expect(page).toContain('bun run build:local');
	});
});
