import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The workflow triggers, asserted rather than read.
 *
 * Two mistakes are cheap to make here and invisible once made. A bot branch listed under `push:`
 * runs every gate TWICE per bump, because the pull request's own `synchronize` run already covers
 * it -- and the second copy only appears once the bot pushes with a credential that triggers
 * workflows at all, so it cannot be noticed while the runs are being held. And a `branches:` filter
 * under `pull_request:` matches the BASE branch, not the head, so `interp/*` there reads like it
 * gates the interpreter lane and gates nothing.
 *
 * Node lane: it reads `.github/` off the filesystem.
 */

const ROOT = resolve(import.meta.dirname, '../..');
const DIR = join(ROOT, '.github/workflows');

type Trigger = { branches?: string[]; 'paths-ignore'?: string[] };
type Workflow = {
	name: string;
	on: Record<string, Trigger | null>;
	jobs: Record<
		string,
		{
			steps?: {
				id?: string;
				name?: string;
				if?: string;
				run?: string;
				uses?: string;
				env?: Record<string, string>;
				with?: Record<string, string>;
			}[];
		}
	>;
};

function workflows(): { file: string; doc: Workflow }[] {
	return readdirSync(DIR)
		.filter((f) => f.endsWith('.yml'))
		.map((file) => ({ file, doc: parse(readFileSync(join(DIR, file), 'utf8')) as Workflow }));
}

/** every `run:` line in a workflow, flattened, so a step's command can be asserted */
function runs(doc: Workflow): string {
	return Object.values(doc.jobs ?? {})
		.flatMap((job) => job.steps ?? [])
		.map((step) => step.run ?? '')
		.join('\n');
}

describe('a step that pipes through tee', () => {
	// the default shell has no pipefail, so the step reports tee's status and a failed command
	// upstream of it passes; the interpreter fetch died on its seam check and the run went green
	it('sets pipefail, or the step reports the status of tee', () => {
		const bare: string[] = [];
		for (const { file, doc } of workflows()) {
			for (const job of Object.values(doc.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					const run = step.run ?? '';
					if (/\|\s*tee\b/.test(run) && !/pipefail/.test(run)) {
						bare.push(`${file}: ${step.name ?? run.slice(0, 40)}`);
					}
				}
			}
		}
		expect(bare).toEqual([]);
	});
});

/** the branches that only ever carry bot-authored pull requests */
const BOT_BRANCHES = ['renovate/*', 'interp/*'];

describe('the trigger filters', () => {
	it('parses every workflow, so none of these assertions is vacuous', () => {
		const all = workflows();
		expect(all.length).toBeGreaterThanOrEqual(8);
		for (const { file, doc } of all) {
			expect(doc.on, `${file} declares no triggers`).toBeDefined();
		}
	});

	it('never builds a bot branch on push, because its pull request already does', () => {
		for (const { file, doc } of workflows()) {
			const push = doc.on?.push;
			if (!push?.branches) continue;
			for (const bot of BOT_BRANCHES) {
				expect(push.branches, `${file} would run twice per bot bump`).not.toContain(bot);
			}
		}
	});

	it('leaves the three required checks unfiltered by path, so they always report', () => {
		// master's ruleset requires Gate Suites, test and format; a path filter that skips one
		// leaves a pull request waiting on a check that will never run
		for (const file of ['build.yml', 'coverage.yml', 'prettier.yml']) {
			const doc = parse(readFileSync(join(DIR, file), 'utf8')) as Workflow;
			expect(
				doc.on.pull_request?.['paths-ignore'],
				`${file} filters a required check`
			).toBeUndefined();
		}
	});
});

describe('the metrics lane', () => {
	const doc = () => parse(readFileSync(join(DIR, 'metrics.yml'), 'utf8')) as Workflow;

	it('produces the artifacts before it measures them', () => {
		const text = runs(doc());
		expect(text).toContain('ensure-artifacts.ts');
		expect(text.indexOf('ensure-artifacts.ts')).toBeLessThan(text.indexOf('bun run metrics '));
	});

	it('takes its baseline from an archived run rather than a committed file', () => {
		expect(runs(doc())).toContain('fetch-baseline.ts');
		expect(runs(doc())).toContain('--baseline-metrics=');
	});

	it('can read another run to fetch that baseline', () => {
		const perms = (doc().jobs.collect as unknown as { permissions: Record<string, string> })
			.permissions;
		expect(perms.actions).toBe('read');
		expect(perms['pull-requests']).toBe('write');
	});

	it('does not reach for a release payload unless one was named', () => {
		// the unconditional `bun run hydrate` fell through to a full source build and died in
		// assets:drupal:sql, then continue-on-error hid it and 8 of 17 checks reported skipped
		const steps = doc().jobs.collect?.steps ?? [];
		const hydrate = steps.filter((s) => (s.run ?? '').includes('run hydrate'));
		expect(hydrate.length).toBeGreaterThan(0);
		for (const step of hydrate) {
			expect(step.run).toContain('--payload-only');
		}
	});
});

describe('the interpreter lane', () => {
	const doc = () => parse(readFileSync(join(DIR, 'interpreter.yml'), 'utf8')) as Workflow;

	it('reconciles as the bot, so no proposal is attributed to a maintainer', () => {
		const doc_ = doc();
		const reconcile = (doc_.jobs.interpreter?.steps ?? []).find((s) =>
			(s.run ?? '').includes('interp-proposal.ts')
		);
		// running this half under a user PAT was tried: the commit came back correctly as
		// github-actions[bot] and the pull request came back authored by a person
		expect(reconcile?.env?.GH_TOKEN).toBe('${{ github.token }}');
		expect(JSON.stringify(reconcile?.env ?? {})).not.toContain('PHASM_TOKEN');
	});

	it('spends PHASM_TOKEN only on the other repository it exists to reach', () => {
		const steps = doc().jobs.interpreter?.steps ?? [];
		const usingPhasm = steps.filter((s) => JSON.stringify(s.env ?? {}).includes('PHASM_TOKEN'));
		expect(usingPhasm.map((s) => s.name)).toEqual(['Fetch and Pack the New Interpreter']);
	});

	it('checks out with the default credential, since nothing here pushes over git', () => {
		const checkout = (doc().jobs.interpreter?.steps ?? []).find((s) =>
			(s.uses ?? '').startsWith('actions/checkout')
		);
		expect(checkout?.with?.token).toBeUndefined();
	});

	it('reconciles rather than creating a branch per artifact', () => {
		expect(runs(doc())).toContain('interp-proposal.ts');
	});

	// the pin is only worth reading if the bytes under it came from phasm's own build workflow
	it('verifies the fetched interpreter against phasm provenance before anything prices or proposes it', () => {
		const steps = doc().jobs.interpreter?.steps ?? [];
		const at = (name: string) => steps.findIndex((s) => s.name === name);
		const verify = at('Verify the Interpreter Attestation');
		expect(verify).toBeGreaterThan(at('Fetch and Pack the New Interpreter'));
		for (const later of [
			'Price the New Bundle Against the Free Ceiling',
			'Build the Deploy Payload',
			'Upload the Payload',
			'Reconcile the Pin into One Pull Request'
		]) {
			expect(verify, later).toBeLessThan(at(later));
		}
		const run = steps[verify]?.run ?? '';
		expect(run).toContain('gh attestation verify');
		expect(run).toContain('--signer-workflow drupflare/phasm/.github/workflows/build.yml');
		expect(run).toContain('set -euo pipefail');
		expect(run).toContain('exit 1');
		expect(steps[verify]?.if).toContain('SKIPPED');
	});
});

/**
 * The two lanes that publish a payload to the CDN.
 *
 * WHAT THIS EXISTS TO CATCH IS A PREFIX THAT DRIFTS. The resolver in `scripts/hydrate/run.ts` derives
 * its candidate URLs from `scripts/cdn/payload.ts`; if a workflow ever grows its own
 * `wrangler r2 object put payloads/...` line, the two can disagree and the symptom is a deploy that
 * silently falls through to a source build. So the workflows are asserted to go through the script
 * rather than to spell a key, which is the only form that cannot drift.
 */
describe('the payload publishing lanes', () => {
	const byFile = (file: string) => workflows().find((w) => w.file === file)?.doc as Workflow;

	it('publishes from both lanes through the shared script, never a hand-spelled key', () => {
		for (const file of ['build.yml', 'release.yml']) {
			const text = readFileSync(join(DIR, file), 'utf8');
			expect(text, `${file} should publish`).toContain('publish/payload.ts');
			// a literal key here is the drift this guard exists for
			expect(text, `${file} spells a key`).not.toMatch(/r2 object put/);
		}
	});

	it('gives each lane its own line: a release is versioned, a push is the branch tip', () => {
		expect(runs(byFile('release.yml'))).toContain('publish/payload.ts --release');
		expect(runs(byFile('build.yml'))).toContain('publish/payload.ts --dev');
	});

	it('never publishes a branch payload from a pull request, which has no branch line', () => {
		const job = byFile('build.yml').jobs['dev-payload'] as { if?: string } | undefined;
		expect(job).toBeDefined();
		expect(job?.if).toContain("github.event_name == 'push'");
	});

	it('publishes only after the gate, so a red commit does not become a dev payload', () => {
		const job = byFile('build.yml').jobs['dev-payload'] as { needs?: string } | undefined;
		expect(job?.needs).toBe('gate');
	});

	it('verifies the sums before uploading, in both lanes', () => {
		for (const file of ['build.yml', 'release.yml']) {
			const text = readFileSync(join(DIR, file), 'utf8');
			const check = text.indexOf('sha256sum -c SHA256SUMS');
			const publish = text.indexOf('publish/payload.ts');
			expect(check, `${file} checks sums`).toBeGreaterThanOrEqual(0);
			expect(publish, `${file} publishes after checking`).toBeGreaterThan(check);
		}
	});

	/**
	 * A RELEASE PREFIX OUTRANKS THE GITHUB RELEASE IN `hydrate`, so publishing one before the payload
	 * has been checked leaves a resolvable payload for a version that may never be released. The run
	 * of 2026-09-13 is the case: the payload built, verification then failed, and nothing was
	 * published. Under the wrong order that failure would have left `payloads/v1.0.0/` behind for
	 * every `bun run hydrate` to prefer.
	 *
	 * Asserted against the LAST check rather than a step name, because which checks verify the
	 * hydrated tree is free to change; what may not change is that publishing follows all of them.
	 * This lane ran a second full `bun run test` until 2026-09-19 and now runs the bundle pricing and
	 * a render smoke, which is the same claim about a different pair of steps.
	 */
	it('publishes a release payload only after every hydrated-tree check has run', () => {
		const text = readFileSync(join(DIR, 'release.yml'), 'utf8');
		const publish = text.indexOf('publish/payload.ts');
		expect(publish).toBeGreaterThan(0);
		for (const check of ['release:check', 'release:smoke']) {
			const at = text.indexOf(check);
			expect(at, `release.yml runs ${check}`).toBeGreaterThanOrEqual(0);
			expect(publish, `publishes after ${check}`).toBeGreaterThan(at);
		}
	});

	/**
	 * The smoke is what replaced the second full suite, so a lane that lost it would publish a
	 * payload nothing ever booted -- sums and a dry-run both pass on a tree whose interpreter cannot
	 * start.
	 */
	it('boots the hydrated payload before publishing it', () => {
		const step = Object.values(byFile('release.yml').jobs)
			.flatMap((job) => job.steps ?? [])
			.find((s) => (s.run ?? '').includes('release:smoke'));
		expect(step).toBeDefined();
	});

	it('hands both lanes the credential the bucket needs', () => {
		for (const file of ['build.yml', 'release.yml']) {
			const step = Object.values(byFile(file).jobs)
				.flatMap((job) => job.steps ?? [])
				.find((s) => (s.run ?? '').includes('publish/payload.ts'));
			expect(step?.env?.['CLOUDFLARE_ACCOUNT_ID'], file).toBeDefined();
			expect(step?.env?.['CLOUDFLARE_API_TOKEN'], file).toBeDefined();
		}
	});

	/**
	 * The managed bundle is built from the hydrated tree and its checksum joins `SHA256SUMS` below
	 * the payload line, the one `hydrate` reads. Published after the payload, from the same lane.
	 */
	it('builds the managed bundle from the hydrated tree and publishes it after the payload', () => {
		const text = readFileSync(join(DIR, 'release.yml'), 'utf8');
		const smoke = text.indexOf('release:smoke');
		const build = text.indexOf('build/managed-bundle.ts');
		const payload = text.indexOf('publish/payload.ts');
		const bundle = text.indexOf('publish/bundle.ts');
		expect(build, 'builds after the smoke').toBeGreaterThan(smoke);
		expect(payload, 'the payload publishes after the bundle is summed').toBeGreaterThan(build);
		expect(bundle, 'the bundle publishes after the payload').toBeGreaterThan(payload);
		const step = Object.values(byFile('release.yml').jobs)
			.flatMap((job) => job.steps ?? [])
			.find((s) => (s.run ?? '').includes('publish/bundle.ts'));
		expect(step?.env?.['CLOUDFLARE_ACCOUNT_ID']).toBeDefined();
		expect(step?.env?.['CLOUDFLARE_R2_KEY_ID']).toBeDefined();
		expect(step?.env?.['CLOUDFLARE_R2_SECRET_ACCESS_KEY']).toBeDefined();
	});

	it('puts the bundle tarball on the release beside the payload', () => {
		const text = readFileSync(join(DIR, 'release.yml'), 'utf8');
		expect(text).toContain('dist/drupflare-managed-bundle-${{ env.VERSION }}.tar.gz');
	});
});

/**
 * The box bundle is the canonical dry-run `release:check` already runs, packed before the release
 * is cut.
 *
 * It cannot be packed after: a published release takes no new assets (the managed bundle's own
 * section in the build docs says so), so a pack step in the job that follows publishing would fail on
 * its upload and leave a release that never gets the file. And a second `wrangler deploy --dry-run`
 * of the same config would be a second build, whose bytes could differ from the ones the job
 * measured. So `release:check` keeps the canonical output where the packer reads it, the archive
 * rides the same artifact and release as the payload, and the last job fetches it back.
 */
describe('the box bundle on the release', () => {
	const byFile = (file: string) => workflows().find((w) => w.file === file)?.doc as Workflow;
	type Steps = NonNullable<Workflow['jobs'][string]['steps']>;
	const steps = (name: string) => byFile('release.yml').jobs[name]?.steps as Steps;
	const at = (list: Steps, name: string) => list.findIndex((s) => s.name === name);
	const text = () => readFileSync(join(DIR, 'release.yml'), 'utf8');

	it('packs the canonical dry-run that release:check keeps, with no wrangler build of its own', () => {
		const payload = steps('payload');
		const pack = payload[at(payload, 'Pack the Box Bundle')]?.run ?? '';
		expect(pack).toContain('scripts/build/box-bundle.ts');
		expect(pack).toContain('--outdir=dist/dry-run/wrangler');
		expect(pack).not.toContain('wrangler deploy');
		expect(at(payload, 'Pack the Box Bundle')).toBeGreaterThan(
			payload.findIndex((s) => (s.run ?? '').includes('release:check'))
		);
		const release = readFileSync(join(ROOT, 'scripts/release/payload.ts'), 'utf8');
		expect(release).toContain("join(root, 'dist/dry-run', config.replace(/\\.jsonc$/, ''))");
	});

	it('appends its sum below the managed bundle, the payload line staying first', () => {
		const payload = steps('payload');
		const sums = (name: string) => payload[at(payload, name)]?.run ?? '';
		expect(sums('Build the Managed Bundle')).toContain('>> SHA256SUMS');
		expect(sums('Pack the Box Bundle')).toContain('--sums=dist/SHA256SUMS');
		expect(sums('Pack the Box Bundle')).toContain('sha256sum -c SHA256SUMS');
		expect(at(payload, 'Pack the Box Bundle')).toBeGreaterThan(
			at(payload, 'Build the Managed Bundle')
		);
	});

	it('packs before anything is published, so a refused bundle stops the release', () => {
		const payload = steps('payload');
		const pack = at(payload, 'Pack the Box Bundle');
		const publish = payload.findIndex((s) => (s.run ?? '').includes('publish/payload.ts'));
		expect(pack).toBeGreaterThan(0);
		expect(publish).toBeGreaterThan(pack);
	});

	it('hands the archive to the publish job and puts it on the release', () => {
		expect(text()).toContain('dist/${{ env.BOX }}');
		expect(text()).toContain('dist/drupflare-box-bundle-${{ env.VERSION }}.tar.gz');
		const read = steps('payload').find((s) => s.name === 'Read the Version')?.run ?? '';
		expect(read).toContain('BOX=drupflare-box-bundle-${VERSION}.tar.gz');
	});

	it('builds each deploy config once in the last job, and adds no third dry-run', () => {
		const last = steps('deploy-path');
		const dryRuns = last.filter((s) => (s.run ?? '').includes('deploy --dry-run'));
		expect(dryRuns.map((s) => s.name)).toEqual([
			'Bundle the Canonical Config',
			'Bundle the Managed Config'
		]);
	});

	it('fetches the published asset and checks its sum and its root, with no write access', () => {
		const last = steps('deploy-path');
		const check = last[at(last, 'Check the Box Bundle as a Box Would Fetch It')]?.run ?? '';
		expect(check).toContain('https://github.com/${GITHUB_REPOSITORY}/releases/download/${TAG}');
		expect(check).toContain('"$BASE/SHA256SUMS"');
		expect(check).toContain('sha256sum /tmp/box.tar.gz');
		expect(check).toContain("grep -qx 'site.js'");
		expect(check).toContain("grep -qx 'assets.manifest'");
		expect(check).toContain("grep -qx 'assets/drupal-pf/core.pf.bin'");
		expect(check).toContain("grep -qx 'box.vars'");
		expect(check).toContain("grep -q '^assets/bootimage/'");
		const permissions = (
			byFile('release.yml').jobs['deploy-path'] as unknown as {
				permissions: Record<string, string>;
			}
		).permissions;
		expect(permissions.contents).toBe('read');
	});
});

/**
 * The release manifest and the dashboard announcement.
 *
 * The manifest is built before anything is published, so a refused build stops the release. The
 * announcement is its own job after the release exists: it needs a published manifest URL, and a
 * missing secret there must show red without holding back the deploy-path check.
 */
describe('the release manifest and the release announcement', () => {
	const byFile = (file: string) => workflows().find((w) => w.file === file)?.doc as Workflow;
	type Steps = NonNullable<Workflow['jobs'][string]['steps']>;
	const steps = (name: string) => byFile('release.yml').jobs[name]?.steps as Steps;
	const at = (list: Steps, name: string) => list.findIndex((s) => s.name === name);
	const text = () => readFileSync(join(DIR, 'release.yml'), 'utf8');

	it('writes the manifest after the box bundle is summed and before anything is published', () => {
		const payload = steps('payload');
		const manifest = at(payload, 'Write the Release Manifest');
		expect(payload[manifest]?.run).toContain('scripts/release/event.ts manifest');
		expect(manifest).toBeGreaterThan(at(payload, 'Pack the Box Bundle'));
		const publish = payload.findIndex((s) => (s.run ?? '').includes('publish/payload.ts'));
		expect(publish).toBeGreaterThan(manifest);
	});

	it('hands the manifest to the publish job and puts it on the release', () => {
		const read = steps('payload').find((s) => s.name === 'Read the Version')?.run ?? '';
		expect(read).toContain('RELEASE_MANIFEST=drupflare-release-manifest-${VERSION}');
		expect(text()).toContain('dist/${{ env.RELEASE_MANIFEST }}');
		expect(text()).toContain('dist/drupflare-release-manifest-${{ env.VERSION }}');
	});

	it('announces in a job of its own, after the release, on master only', () => {
		const job = byFile('release.yml').jobs['announce'] as unknown as {
			needs: string;
			if: string;
			permissions: Record<string, string>;
			steps: Steps;
		};
		expect(job.needs).toBe('publish');
		expect(job.if).toContain("github.ref_name == 'master'");
		expect(job.permissions).toEqual({ contents: 'read' });
		const post = job.steps.find((s) => (s.run ?? '').includes('scripts/release/event.ts post'));
		expect(post).toBeDefined();
		expect(job.steps.indexOf(post!)).toBe(job.steps.length - 1);
	});

	it('takes the URL from a repository variable and the secret from a repository secret', () => {
		const post = steps('announce').find((s) => s.name === 'Post the Release Event');
		expect(post?.env?.['DASHBOARD_RELEASE_URL']).toBe('${{ vars.DASHBOARD_RELEASE_URL }}');
		expect(post?.env?.['DASHBOARD_RELEASE_SECRET']).toBe(
			'${{ secrets.DASHBOARD_RELEASE_SECRET }}'
		);
		expect(post?.run).not.toContain('secrets.');
		expect(post?.run).not.toContain('--dry-run');
		expect(post?.run).not.toContain('echo');
	});

	it('leaves the secret out of every other job and every other workflow', () => {
		const doc = byFile('release.yml');
		for (const [name, job] of Object.entries(doc.jobs)) {
			if (name === 'announce') continue;
			expect(JSON.stringify(job), name).not.toContain('DASHBOARD_RELEASE');
		}
		for (const { file, doc: other } of workflows()) {
			if (file === 'release.yml') continue;
			expect(JSON.stringify(other), file).not.toContain('DASHBOARD_RELEASE');
			expect(runs(other), file).not.toContain('release/event.ts');
		}
	});

	it('uses actions at a major tag and the latest Bun, with no comment inside the job', () => {
		const job = byFile('release.yml').jobs['announce'] as unknown as { steps: Steps };
		for (const step of job.steps) {
			if (step.uses !== undefined && !step.uses.startsWith('./')) {
				expect(step.uses, step.uses).toMatch(/@v\d+$/);
			}
		}
		const bun = job.steps.find((s) => s.uses?.startsWith('oven-sh/setup-bun'));
		expect(bun?.with?.['bun-version']).toBe('latest');
		const source = text();
		const from = source.indexOf('\n  announce:');
		const block = source.slice(from, source.indexOf('\n  deploy-path:'));
		expect(block.split('\n').filter((l) => l.trim().startsWith('#'))).toEqual([]);
	});
});

/**
 * A cache key interpolating an empty step output does not fail; it becomes the constant prefix
 * before it. `drupal-${{ steps.drupalver.outputs.version }}` with no value is the key `drupal-`,
 * which `actions/cache` restores by prefix, so the job gets whichever tree was cached last under
 * ANY version. Three lanes went red on a tree holding 11.4.6 while the lock asked for 11.4.7, and
 * the renovate pull request that produced the bump was green on the same code because its prefix
 * happened to hit the 11.4.7 entry its own sibling job had just written.
 *
 * A failing command substitution inside `echo` is discarded by the echo that wraps it, so a step
 * that resolves the version has to be checked on its own output.
 */
describe('the Drupal tree cache key', () => {
	/** ids whose `outputs.version` some cache key in this job interpolates */
	function keyedOn(steps: { with?: Record<string, string> }[]): Set<string> {
		const ids = new Set<string>();
		for (const step of steps) {
			for (const value of Object.values(step.with ?? {})) {
				for (const match of String(value).matchAll(
					/steps\.([A-Za-z0-9_-]+)\.outputs\.version/g
				)) {
					ids.add(match[1] as string);
				}
			}
		}
		return ids;
	}

	it('finds a job to check, so neither assertion below is vacuous', () => {
		const jobs = workflows().flatMap(({ doc }) =>
			Object.values(doc.jobs ?? {}).filter((job) => keyedOn(job.steps ?? []).size > 0)
		);
		expect(jobs.length).toBeGreaterThanOrEqual(5);
	});

	it('installs before resolving, since the version comes from a generated module', () => {
		for (const { file, doc } of workflows()) {
			for (const [name, job] of Object.entries(doc.jobs ?? {})) {
				const steps = job.steps ?? [];
				const ids = keyedOn(steps);
				if (ids.size === 0) continue;
				const install = steps.findIndex((s) => (s.run ?? '').includes('bun install'));
				expect(
					install,
					`${file}:${name} keys a cache on a version it never installs for`
				).toBeGreaterThanOrEqual(0);
				for (const id of ids) {
					const at = steps.findIndex((s) => s.id === id);
					expect(
						at,
						`${file}:${name} resolves '${id}' before bun install, so the key is a bare prefix`
					).toBeGreaterThan(install);
				}
			}
		}
	});

	it('refuses an empty version rather than emitting a bare prefix', () => {
		for (const { file, doc } of workflows()) {
			for (const [name, job] of Object.entries(doc.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					const run = step.run ?? '';
					if (!run.includes('--print-version')) continue;
					expect(run, `${file}:${name} would emit an empty version`).toMatch(
						/test -n "\$version"/
					);
				}
			}
		}
	});
});

/**
 * Development builds follow the siblings and a release pins them.
 *
 * "Build from source" means the latest pushed code of the module, the driver and the stream client,
 * so a push to any of them reaches the worker's own lanes without anyone cutting a tag. Only the
 * release lane builds from the tags `composer.lock` names, because what it ships has to be
 * reproducible from a version.
 */
describe('the sibling checkouts', () => {
	const SIBLINGS = './.github/actions/siblings';

	it('are pinned to composer.lock by the release workflow and by nothing else', () => {
		for (const { file, doc } of workflows()) {
			for (const [name, job] of Object.entries(doc.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					if (step.uses !== SIBLINGS) continue;
					const pinned = step.with?.pin === 'true';
					expect(pinned, `${file}:${name} pin`).toBe(file === 'release.yml');
				}
			}
		}
	});
});

/**
 * The contrib job installs the census into `drupal-src` and swaps a fixture pack in, so it may only
 * read the caches other jobs write: a save from here would store that tree under the key the gate
 * restores a stock tree from. It skips on a marker, and a marker written before the lane passed
 * would turn a red run into a green one on the next push.
 */
describe('the contrib job', () => {
	const job = () =>
		(parse(readFileSync(join(DIR, 'build.yml'), 'utf8')) as Workflow).jobs
			.contrib as unknown as {
			needs?: string;
			'timeout-minutes'?: number;
			steps: NonNullable<Workflow['jobs'][string]['steps']>;
		};
	const at = (name: string) => job().steps.findIndex((s) => s.name === name);

	it('waits for the gate and carries no schedule of its own', () => {
		const doc = parse(readFileSync(join(DIR, 'build.yml'), 'utf8')) as Workflow;
		expect(job().needs).toBe('gate');
		expect(doc.on.schedule).toBeUndefined();
		expect(job()['timeout-minutes']).toBe(60);
	});

	it('restores the drupal tree and the pack without ever saving them', () => {
		for (const name of ['Restore Drupal Tree', 'Restore the Built Pack']) {
			expect(job().steps[at(name)]?.uses, name).toContain('actions/cache/restore@');
		}
	});

	it('keys the marker on the siblings, the week and the registry', () => {
		const key = job().steps[at('Restore the Pass Marker')]?.with?.key ?? '';
		for (const part of [
			'steps.key.outputs.week',
			'steps.key.outputs.siblings',
			'config/modules.yml',
			'tests/integration/module/contrib-*.spec.ts'
		]) {
			expect(key, part).toContain(part);
		}
		expect(runs({ jobs: { contrib: job() } } as unknown as Workflow)).toContain(
			'git -C ".siblings/$s" rev-parse HEAD'
		);
	});

	it('skips every later step on a marker hit except the summary', () => {
		const first = at('Restore the Pass Marker');
		for (const step of job().steps.slice(first + 1)) {
			if (
				step.name === 'Contrib Lane to Job Summary' ||
				step.name === 'Upload the Contrib Logs'
			)
				continue;
			expect(step.if, step.name).toContain("steps.marker.outputs.cache-hit != 'true'");
		}
	});

	it('writes the marker after the lane and before nothing that can fail', () => {
		expect(at('Write the Pass Marker')).toBe(at('Run the Contrib Lane') + 1);
		const lane = job().steps[at('Run the Contrib Lane')]?.run ?? '';
		expect(lane).toContain('pipefail');
		expect(lane).toContain('test:contrib');
		expect(at('Install the Census')).toBeLessThan(at('Run the Contrib Lane'));
	});

	it('uploads logs on failure only, for seven days, and never the pack', () => {
		const step = job().steps[at('Upload the Contrib Logs')] as {
			if?: string;
			with?: Record<string, string | number>;
		};
		expect(step.if).toContain('failure()');
		expect(step.with?.['retention-days']).toBe(7);
		expect(String(step.with?.path)).not.toContain('assets');
		expect(String(step.with?.path)).not.toContain('shipping');
	});
});

type Job = {
	needs?: string | string[];
	if?: string;
	'timeout-minutes'?: number | string;
	permissions?: Record<string, string>;
	concurrency?: { group: string; 'cancel-in-progress': boolean };
	strategy?: {
		'fail-fast'?: boolean;
		'max-parallel'?: number;
		matrix?: { shard?: number[]; include?: { fixture: string; timeout: number }[] };
	};
	steps: NonNullable<Workflow['jobs'][string]['steps']>;
};

describe('the pack suites lane', () => {
	const jobs = () =>
		(parse(readFileSync(join(DIR, 'e2e.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs;
	const step = (job: Job | undefined, name: string) => job?.steps.find((s) => s.name === name);

	it('shards the gate over a matrix and never stops the other shards on a failure', () => {
		const gate = jobs().gate;
		expect(gate?.strategy?.['fail-fast']).toBe(false);
		expect(gate?.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
		const run = step(gate, 'Run the Gate Shard With the Pack Asserted')?.run ?? '';
		expect(run).toContain('--shard=${{ matrix.shard }}/${{ strategy.job-total }}');
		expect(run).toContain('--reporter=blob');
	});

	it('zeroes the thresholds in a shard, since each one sees a fraction of the coverage', () => {
		const run = step(jobs().gate, 'Run the Gate Shard With the Pack Asserted')?.run ?? '';
		for (const metric of ['lines', 'functions', 'branches', 'statements']) {
			expect(run, `${metric} would fail every shard`).toContain(
				`--coverage.thresholds.${metric}=0`
			);
		}
	});

	it('asserts the thresholds once, on the merged reports, and waits for every other job', () => {
		const merge = jobs()['pack-suites'];
		expect(merge?.needs).toEqual(['gate', 'lane']);
		const run = step(merge, 'Merge the Shards and Assert the Coverage Gate')?.run ?? '';
		expect(run).toContain('--merge-reports --coverage');
		expect(run).not.toContain('thresholds');
		expect(step(merge, 'Fail When a Shard or the e2e Lane Failed')).toBeDefined();
	});

	it('runs the e2e lane as its own job rather than after the gate', () => {
		const lane = jobs().lane;
		expect(lane?.needs).toBeUndefined();
		expect(step(lane, 'Run the e2e Lane')?.run).toContain('test:e2e');
		expect(step(jobs().gate, 'Run the e2e Lane')).toBeUndefined();
	});
});

const CERTIFY_CRON = '23 3 * * *';

describe('the certification workflow', () => {
	const e2e = () =>
		parse(readFileSync(join(DIR, 'e2e.yml'), 'utf8')) as {
			on: { schedule?: { cron: string }[] };
			jobs: Record<string, Job>;
		};
	const doc = () =>
		parse(readFileSync(join(DIR, 'certify.yml'), 'utf8')) as {
			on: {
				schedule?: { cron: string }[];
				workflow_dispatch?: {
					inputs?: Record<string, { type?: string; default?: unknown }>;
				};
			};
			jobs: Record<string, Job>;
		};
	const certify = () => doc().jobs.certify as Job;
	const publish = () => doc().jobs['publish-certified'] as Job;
	const crons = () => (doc().on.schedule ?? []).map((s) => s.cron);

	it('runs on the certification cron and carries no other schedule', () => {
		expect(crons()).toEqual([CERTIFY_CRON]);
	});

	it('takes a paid switch, on, and a window on manual dispatch', () => {
		const inputs = doc().on.workflow_dispatch?.inputs ?? {};
		expect(inputs.certify_paid).toMatchObject({ type: 'boolean', default: true });
		expect(inputs.window_days).toMatchObject({ type: 'number', default: 7 });
		expect(inputs.certify).toBeUndefined();
	});

	it('leaves the pack suites workflow with its weekly cron and none of the certification jobs', () => {
		expect((e2e().on.schedule ?? []).map((s) => s.cron)).toEqual(['17 6 * * 1']);
		for (const name of ['plan-certify', 'certify', 'publish-certified'])
			expect(e2e().jobs[name], name).toBeUndefined();
	});

	it('keeps the original conditions on live-deploy and pack-suites', () => {
		expect(e2e().jobs['live-deploy']?.if).toContain("github.event_name != 'pull_request'");
		expect(e2e().jobs['pack-suites']?.if).toContain('!cancelled()');
	});

	it('picks its fixtures in a planning job that every certify job follows', () => {
		const plan = doc().jobs['plan-certify'] as Job;
		expect(plan.needs).toBeUndefined();
		expect(plan.if).toBeUndefined();
		expect(certify().needs).toBe('plan-certify');
		expect(JSON.stringify(certify().strategy?.matrix)).toContain(
			'needs.plan-certify.outputs.matrix'
		);
	});

	it('allows the paid fallback unless a named variable or input turns it off', () => {
		const pick = (doc().jobs['plan-certify'] as Job).steps.find(
			(x) => x.name === "Pick Today's Fixtures"
		);
		const text = JSON.stringify(pick);
		expect(text).toContain('vars.CERTIFY_PAID');
		expect(text).toContain('inputs.certify_paid');
		expect(text).toContain('PAID_INPUT:-${PAID_VAR:-true}');
	});

	it('runs a fixture on free first and on paid only after a free limit or for a paid-only fixture', () => {
		const names = certify().steps.map((x) => x.name);
		const step = (name: string) => certify().steps.find((x) => x.name === name);
		expect(names.indexOf('Certify the Fixture on Free')).toBeLessThan(
			names.indexOf('Certify the Fixture on Paid')
		);
		expect(JSON.stringify(step('Certify the Fixture on Free'))).toContain(
			"matrix.plan == 'free'"
		);
		expect(JSON.stringify(step('Certify the Fixture on Free'))).toContain('--fallback');
		const paid = JSON.stringify(step('Certify the Fixture on Paid'));
		expect(paid).toContain("matrix.plan == 'paid'");
		expect(paid).toContain("steps.free.outputs.limited == 'true'");
		expect(paid).toContain('--out=certified-records/paid');
		expect(JSON.stringify(step('Tear Down the Paid Throwaway'))).toContain('always()');
		expect(JSON.stringify(step('Tear Down the Free Throwaway'))).toContain('always()');
	});

	it('keeps each plan on its own account', () => {
		const text = (name: string) =>
			JSON.stringify(certify().steps.find((x) => x.name === name)?.env);
		expect(text('Certify the Fixture on Free')).toContain('DRUPFLARE_CLOUDFLARE_ACCOUNT_ID');
		expect(text('Certify the Fixture on Free')).not.toMatch(/secrets\.CLOUDFLARE_/);
		expect(text('Certify the Fixture on Paid')).toMatch(/secrets\.CLOUDFLARE_ACCOUNT_ID/);
		expect(text('Certify the Fixture on Paid')).not.toContain('DRUPFLARE_CLOUDFLARE');
	});

	it('keeps running the other fixtures when one fails', () => {
		expect(certify().strategy?.['fail-fast']).toBe(false);
	});

	it('checks out and installs drangler before the run that lands a native database with it', () => {
		const names = certify().steps.map((x) => x.name);
		const run = names.indexOf('Certify the Fixture on Free');
		expect(names.indexOf('Check Out drangler')).toBeGreaterThan(-1);
		expect(names.indexOf('Check Out drangler')).toBeLessThan(run);
		expect(names.indexOf('Install drangler')).toBeLessThan(run);
		for (const name of ['Certify the Fixture on Free', 'Certify the Fixture on Paid']) {
			const step = certify().steps.find((x) => x.name === name);
			expect(JSON.stringify(step), name).toContain('.siblings/drangler/src/cli.ts');
			expect(JSON.stringify(step), name).toContain('"DRANGLER"');
		}
	});

	it('takes each job timeout from its matrix entry', () => {
		expect(certify()['timeout-minutes']).toBe('${{ matrix.timeout }}');
	});

	it('lists each fixture once, and every fixture is a corpus entry', () => {
		const cfg = parse(readFileSync(join(ROOT, 'config/corpus-certify.yml'), 'utf8')) as {
			fixtures: string[];
			profileFixtures: string[];
			paidFixtures?: string[];
		};
		expect(cfg.fixtures.length).toBeGreaterThan(0);
		expect(new Set(cfg.fixtures).size).toBe(cfg.fixtures.length);
		const corpus = parse(readFileSync(join(ROOT, 'config/corpus.yml'), 'utf8')) as {
			repos: { id: string }[];
		};
		const known = new Set(corpus.repos.map((r) => r.id));
		for (const id of cfg.fixtures) expect(known.has(id), id).toBe(true);
		for (const id of [...cfg.profileFixtures, ...(cfg.paidFixtures ?? [])])
			expect(cfg.fixtures, id).toContain(id);
	});

	it('queues each fixture in its own group and never cancels a run in progress', () => {
		expect(certify().concurrency?.group).toMatch(/^certify-drupflare-account-/);
		expect(certify().concurrency?.group).toContain('matrix.fixture');
		expect(certify().concurrency?.['cancel-in-progress']).toBe(false);
	});

	it('keeps two runs of one fixture apart: group, throwaway name and record artifact', () => {
		expect(certify().concurrency?.group).toContain('matrix.run');
		const steps = JSON.stringify(certify().steps);
		for (const call of steps.match(/certify\.ts (?:--fixture|--teardown)[^"]*/g) ?? [])
			expect(call).toContain('--run=${{ matrix.run }}');
		// two expressions or a flag written back to back reach the script as one argument
		expect(steps).not.toMatch(/\}\}(\$\{\{|--)/);
		const upload = certify().steps.find((x) => x.name === 'Upload the Record');
		expect(JSON.stringify(upload)).toContain('matrix.run');
	});

	it('uses no secret outside the DRUPFLARE and paid account pairs', () => {
		const text = JSON.stringify(certify());
		expect(text).toContain('secrets.DRUPFLARE_CLOUDFLARE_ACCOUNT_ID');
		expect(text).toContain('secrets.DRUPFLARE_CLOUDFLARE_API_TOKEN');
		expect(text).not.toContain('secrets.FREE_');
		expect(text).not.toContain('secrets.STUDENT_');
		expect(text).toContain('--plan=free');
		expect(text).toContain('--plan=paid');
	});

	it('runs both teardowns whatever the certify step did', () => {
		for (const name of ['Tear Down the Free Throwaway', 'Tear Down the Paid Throwaway']) {
			const teardown = certify().steps.find((s) => s.name === name);
			expect(teardown?.if, name).toContain('always()');
		}
	});

	it('treats an exhausted budget as a warning rather than a failure, and a free limit as the cue for paid', () => {
		const find = (n: string) => certify().steps.find((s) => s.name === n)?.run ?? '';
		for (const n of ['Certify the Fixture on Free', 'Certify the Fixture on Paid']) {
			expect(find(n), n).toContain('= 3');
			expect(find(n), n).toContain('::warning::');
		}
		expect(find('Certify the Fixture on Free')).toContain('= 4');
		expect(find('Certify the Fixture on Free')).toContain('limited=true');
	});

	it('publishes only after the certify matrix, from its own job', () => {
		expect(publish().needs).toEqual(['plan-certify', 'certify']);
		expect(publish().if).toContain("needs.certify.result != 'skipped'");
	});

	it('uploads the history before the status, so a status never names a record the history lacks', () => {
		const run = publish().steps.find((s) => s.name === 'Publish to the CDN')?.run ?? '';
		expect(run.indexOf('certified/history.json')).toBeGreaterThanOrEqual(0);
		expect(run.indexOf('certified/history.json')).toBeLessThan(
			run.indexOf('certified/status.json')
		);
	});

	it('attests the status file before it is published, with attestations write', () => {
		const steps = publish().steps;
		const attest = steps.find((s) => s.name === 'Attest the Status');
		expect(attest?.uses).toMatch(/^actions\/attest-build-provenance@v\d+$/);
		expect(attest?.with?.['subject-path']).toBe('status.json');
		const names = steps.map((s) => s.name);
		expect(names.indexOf('Attest the Status')).toBeLessThan(
			names.indexOf('Publish to the CDN')
		);
		expect(publish().permissions?.attestations).toBe('write');
	});
});
