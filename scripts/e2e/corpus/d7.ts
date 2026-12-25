/**
 * The Drupal 7 install path of the corpus lane.
 *
 * A fixture whose `install` is `d7-docker` is built the way its packaging builds it (drush make of
 * the core make file, then the contrib make file inside the profile) and installed by Drupal 7's own
 * installer in the `corpus-native-d7` image. That is the control. The target is Drupal 11 on the
 * worker with the profile's modules and themes delivered through anachron: every `.info` gets an
 * `.info.yml`, and the lane uploads and enables the modules the native site had enabled.
 */

import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import type { RepoEntry } from './lane';

/** the `install` value of a corpus entry that is built and installed as Drupal 7 */
export const D7_INSTALL = 'd7-docker';

const IMAGE = 'corpus-native-d7';
const nativeDir = () => join(import.meta.dir, 'native-d7');

/**
 * which profile a checkout installs, with the make files that build it; a `prebuilt` checkout is a
 * whole docroot that needs no build
 */
export type D7Plan =
	| { profile: string; coreMake: string; contribMake: string }
	| { profile: string; prebuilt: true };

const CORE_D7_PROFILES = ['standard', 'minimal', 'testing'];

/**
 * Reads the build plan from the top of a checkout: the profile is the file that has a `.profile`
 * and an `.info` of one name, and the make files are the pair every distribution of this kind ships.
 * A docroot with `index.php` is already built, and its profile is the one core does not ship.
 */
export function d7Plan(cloneDir: string): D7Plan {
	const names = readdirSync(cloneDir);
	if (names.includes('index.php') && names.includes('profiles')) {
		const built = readdirSync(join(cloneDir, 'profiles')).find(
			(n) =>
				!CORE_D7_PROFILES.includes(n) &&
				existsSync(join(cloneDir, 'profiles', n, `${n}.profile`))
		);
		if (built === undefined) throw new Error(`no distribution profile in ${cloneDir}/profiles`);
		return { profile: built, prebuilt: true };
	}
	const profile = names
		.filter((n) => n.endsWith('.profile'))
		.map((n) => n.slice(0, -'.profile'.length))
		.find((n) => names.includes(`${n}.info`));
	if (profile === undefined)
		throw new Error(`no <name>.profile beside <name>.info in ${cloneDir}`);
	const coreMake = names.find((n) => n === 'drupal-org-core.make');
	const contribMake = names.find((n) => n === 'drupal-org.make');
	if (coreMake === undefined || contribMake === undefined)
		throw new Error(`${cloneDir} has no drupal-org-core.make and drupal-org.make pair`);
	return { profile, coreMake, contribMake };
}

/** what the install log says was left out: downloads that failed and patches that did not apply */
export type D7Notes = { downloads: string[]; patches: string[] };

/** the failures `drush make --force-complete` printed and went past */
export function d7Notes(log: string): D7Notes {
	const downloads = new Set<string>();
	for (const m of log.matchAll(/Unable to download (\S+) from/g)) downloads.add(m[1] as string);
	const patches = new Set<string>();
	for (const m of log.matchAll(/Unable to patch (\S+) with\s+(\S+?)\.?\s/g))
		patches.add(`${m[1]}: ${m[2]}`);
	return { downloads: [...downloads].sort(), patches: [...patches].sort() };
}

/** the sentence a record carries when the build went past a failure, or undefined */
export function d7NoteText(notes: D7Notes): string | undefined {
	const parts = [
		notes.downloads.length > 0
			? `not stock: ${notes.downloads.length} make downloads failed and were skipped (${notes.downloads.join(', ')})`
			: '',
		notes.patches.length > 0
			? `${notes.patches.length} make patches did not apply (${notes.patches.join(', ')})`
			: ''
	].filter(Boolean);
	return parts.length > 0 ? parts.join('; ') : undefined;
}

/** the facts a Drupal 7 install leaves in `extensions.json` */
export type D7Extensions = {
	core: string;
	modules: string[];
	themes: string[];
	default_theme?: string;
	front?: string;
};

/** the enabled extensions the native site reported, or undefined when the install left none */
export function d7Extensions(out: string): D7Extensions | undefined {
	const file = join(out, 'extensions.json');
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, 'utf8')) as D7Extensions;
		return Array.isArray(parsed.modules) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** one extension the info conversion wrote a file for */
export type Converted = {
	name: string;
	path: string;
	type: string;
	dependencies: string[];
	dropped: string[];
};

/** names with every dependency before the extension that needs it; a cycle keeps its listed order */
export function orderByDependencies(
	names: string[],
	dependencies: Record<string, string[]>
): string[] {
	const wanted = new Set(names);
	const done = new Set<string>();
	const out: string[] = [];
	const visit = (name: string, path: Set<string>) => {
		if (done.has(name) || path.has(name)) return;
		path.add(name);
		for (const dep of dependencies[name] ?? []) if (wanted.has(dep)) visit(dep, path);
		done.add(name);
		out.push(name);
	};
	for (const name of names) visit(name, new Set());
	return out;
}

/**
 * Whether the run renames the Drupal 7 modules that collide with a Drupal 11 core module (views,
 * views_ui, media, link) and delivers them under anachron's aliases; `ANACHRON_RENAME_CORE_COLLISIONS=1`.
 * Off, they are left to the core module of the same name, as before.
 */
export function renameCoreCollisions(env: NodeJS.ProcessEnv = process.env): boolean {
	return env['ANACHRON_RENAME_CORE_COLLISIONS'] === '1';
}

/** the module-to-alias table of anachron's `ModuleAliases::TABLE`, read from its source so they cannot drift */
export function aliasTable(source: string): Record<string, string> {
	const block = /const TABLE = \[([\s\S]*?)\];/.exec(source)?.[1] ?? '';
	return Object.fromEntries(
		[...block.matchAll(/'([a-z0-9_]+)'\s*=>\s*'([a-z0-9_]+)'/g)].map((m) => [m[1], m[2]])
	) as Record<string, string>;
}

/**
 * The directories that hold an aliased module, each with the module its collisions file is passed
 * under: the module the directory is named after, else the first. A module at the source root is
 * left out, as `convert-info.php` skips it.
 */
export function aliasedDirectories(
	files: readonly string[],
	aliases: Readonly<Record<string, string>>
): { dir: string; named: string; modules: string[] }[] {
	const byDir = new Map<string, string[]>();
	for (const file of files) {
		if (!file.endsWith('.info')) continue;
		const module = file.slice(file.lastIndexOf('/') + 1, -'.info'.length);
		const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
		if (dir === '.' || aliases[module] === undefined) continue;
		byDir.set(dir, [...(byDir.get(dir) ?? []), module]);
	}
	return [...byDir].map(([dir, modules]) => ({
		dir,
		modules,
		named: modules.includes(dir.slice(dir.lastIndexOf('/') + 1))
			? dir.slice(dir.lastIndexOf('/') + 1)
			: (modules[0] as string)
	}));
}

/** the module that moved, as `convert-info.php` reports it */
export type MovedModule = { from: string; module: string; path: string };

/**
 * Puts the delivered names on the aliases: a module that moved is delivered, enabled and ordered
 * under its alias, and the native site's enabled list says the alias too. Everything else is as it
 * was, so a module that moved is no longer taken for the core module that shares its old name.
 */
export function applyAliases(
	extensions: D7Extensions,
	converted: readonly Converted[],
	moved: readonly MovedModule[]
): { extensions: D7Extensions; converted: Converted[] } {
	const alias = new Map(moved.map((m) => [m.from, m.module]));
	const rename = (name: string): string => alias.get(name) ?? name;
	return {
		extensions: { ...extensions, modules: extensions.modules.map(rename) },
		converted: converted.map((c) => ({
			...c,
			name: rename(c.name),
			dependencies: c.dependencies.map(rename)
		}))
	};
}

/** the machine names of the modules the Drupal 11 tree ships */
export function coreModuleNames(drupalRoot: string): Set<string> {
	return new Set(readdirSync(join(drupalRoot, 'core', 'modules')));
}

/**
 * The modules to deliver: the enabled ones that were converted, minus the profile itself. A Drupal 7
 * contrib module that shares its machine name with a Drupal 11 core module (views, media, link)
 * would shadow that module, so it is not delivered; the core module answers to the name and the
 * code that depended on the Drupal 7 module's API fails where it calls it.
 */
export function d7Deliverable(
	extensions: D7Extensions,
	converted: Converted[],
	profile: string,
	coreNames: ReadonlySet<string> = new Set()
): { modules: string[]; core: string[]; missing: string[]; shadowed: string[] } {
	const byName = new Map(converted.map((c) => [c.name, c]));
	const modules: string[] = [];
	const core: string[] = [];
	const missing: string[] = [];
	const shadowed: string[] = [];
	for (const name of extensions.modules) {
		const found = byName.get(name);
		if (found === undefined) core.push(name);
		else if (name === profile) continue;
		else if (found.type !== 'module') missing.push(name);
		else if (coreNames.has(name)) shadowed.push(name);
		else modules.push(name);
	}
	return { modules, core, missing, shadowed };
}

/**
 * The delivered modules that need a shadowed module, directly or through another delivered one.
 * They are still delivered, so their own hooks run, but the Drupal 7 API they call on the module
 * that was not delivered (handler classes, plugin registries) has no counterpart in the core
 * module of the same name.
 */
export function dependentsOfShadowed(
	delivered: string[],
	shadowed: string[],
	dependencies: Record<string, string[]>
): string[] {
	const blocked = new Set(shadowed);
	for (let grew = true; grew;) {
		grew = false;
		for (const name of delivered) {
			if (blocked.has(name)) continue;
			if ((dependencies[name] ?? []).some((dep) => blocked.has(dep))) {
				blocked.add(name);
				grew = true;
			}
		}
	}
	return delivered.filter((name) => blocked.has(name));
}

/** what the lane drives for a Drupal 7 fixture: a module-shaped entry over the converted tree */
export type D7Target = {
	/** the corpus entry rewritten as a module delivery of the converted modules */
	entry: RepoEntry;
	/** the converted tree the modules are uploaded from */
	tree: string;
	/** the sentence the install row carries: the control, the conversion and what was left out */
	note: string;
};

/** the control's page reads as one sentence, so a record says what the native site did */
export function controlNote(
	verify: Record<string, { status: number; bytes: number; title: string }> | undefined
): string {
	if (verify === undefined) return 'native control: the installed site was not read';
	const read = Object.entries(verify)
		.map(([page, v]) => `${page} ${v.status}`)
		.join(', ');
	return `native control (Drupal 7 installer, MySQL): ${read}`;
}

/** what a risk report says in one sentence, from the counts `bin/legacy-risk.php` prints */
export function legacyRiskNote(report: { files: number; counts: Record<string, number> }): string {
	const counts = Object.entries(report.counts);
	if (counts.length === 0) return `legacy risk scan of ${report.files} files: nothing counted`;
	return `legacy risk scan of ${report.files} files, for review and not findings: ${counts.map(([k, n]) => `${n} ${k}`).join(', ')}`;
}

/** runs anachron's risk scan over a converted tree; undefined when the checkout has no scanner */
export function d7LegacyRisk(anachron: string, tree: string): string | undefined {
	const script = join(anachron, 'bin', 'legacy-risk.php');
	if (!existsSync(script)) return undefined;
	const run = spawnSync('php', [script, tree], {
		encoding: 'utf8',
		timeout: 300_000,
		maxBuffer: 64 * 1024 * 1024
	});
	if (run.status !== 0) return undefined;
	return legacyRiskNote(JSON.parse(run.stdout) as Parameters<typeof legacyRiskNote>[0]);
}

/**
 * Builds the control, converts the tree and returns what the lane delivers. A failed native install
 * is the fixture's verdict and comes back as `why`.
 */
export function prepareD7(
	repo: RepoEntry,
	work: string,
	native: string,
	anachron: string,
	clone: (repo: RepoEntry, into: string) => void
): { ok: true; target: D7Target } | { ok: false; why: string } {
	const cloneDir = join(work, repo.id);
	clone(repo, cloneDir);
	const out = join(native, repo.id);
	const built = d7NativeInstall(cloneDir, out);
	if (!built.ok) return built;
	const verify = existsSync(join(out, 'verify.json'))
		? (JSON.parse(readFileSync(join(out, 'verify.json'), 'utf8')) as Parameters<
				typeof controlNote
			>[0])
		: d7Verify(cloneDir, out);
	const installed = d7Extensions(out);
	if (installed === undefined)
		return { ok: false, why: 'the native install left no extension list' };
	const plan = d7Plan(cloneDir);
	const tree = join(work, `${repo.id}-d7`);
	const drupalRoot = join(import.meta.dir, '..', '..', '..', 'drupal-src');
	const rename = renameCoreCollisions();
	const profileDir = join(out, 'site', 'profiles', plan.profile);
	const run = d7Convert(
		anachron,
		out,
		plan.profile,
		tree,
		rename ? collisionArgs(anachron, drupalRoot, profileDir, join(work, 'collisions')) : []
	);
	const aliased = rename
		? applyAliases(installed, run.converted, run.movedModules ?? [])
		: { extensions: installed, converted: run.converted };
	const { extensions, converted } = aliased;
	const { modules, core, missing, shadowed } = d7Deliverable(
		extensions,
		converted,
		plan.profile,
		coreModuleNames(drupalRoot)
	);
	const ordered = orderByDependencies(
		modules,
		Object.fromEntries(converted.map((c) => [c.name, c.dependencies]))
	);
	const dropped = converted.flatMap((c) => c.dropped.map((d) => `${c.name} ${d}`));
	const dependents = dependentsOfShadowed(
		ordered,
		shadowed,
		Object.fromEntries(converted.map((c) => [c.name, c.dependencies]))
	);
	const note = [
		controlNote(verify),
		d7NoteText(built.notes),
		`${ordered.length} of ${extensions.modules.length} enabled modules delivered through anachron, ${core.length} core modules left to Drupal 11`,
		(run.movedModules ?? []).length > 0
			? `delivered under aliases because a Drupal 11 core module has the name: ${(run.movedModules ?? []).map((m) => `${m.from} as ${m.module}`).join(', ')}`
			: undefined,
		shadowed.length > 0
			? `not delivered, a Drupal 11 core module has the name: ${shadowed.join(', ')}`
			: undefined,
		dependents.length > 0
			? `${dependents.length} delivered modules call the Drupal 7 API of those (${dependents.slice(0, 8).join(', ')}${dependents.length > 8 ? ', ...' : ''}); pages built on it are refused, not mapped`
			: undefined,
		missing.length > 0 ? `not delivered, not modules: ${missing.join(', ')}` : undefined,
		dropped.length > 0 ? `the info conversion dropped ${dropped.length} entries` : undefined,
		d7LegacyRisk(anachron, tree)
	]
		.filter(Boolean)
		.join('; ');
	return {
		ok: true,
		target: {
			entry: { ...repo, install: 'modify', modules: ordered },
			tree,
			note
		}
	};
}

/** the docker arguments both steps share; the container runs as root for the database and chowns /out back */
function mounts(out: string, cloneDir: string): string[] {
	return [
		'-e',
		`HOST_UID=${process.getuid?.() ?? 1000}`,
		'-e',
		`HOST_GID=${process.getgid?.() ?? 1000}`,
		'-v',
		`${nativeDir()}:/d7:ro`,
		'--memory',
		'4g',
		'--cpus',
		'4',
		'-v',
		`${out}:/out`,
		'-v',
		`${cloneDir}:/clone:ro`
	];
}

/**
 * Builds and installs a Drupal 7 distribution in Docker. The result is `<out>/site` (the tree),
 * `<out>/mysql` (the database), `<out>/site.sql`, `<out>/extensions.json` and the log. A failed install is returned with the
 * line that explains it, because that failure is the repository's row, not the lane's.
 */
export function d7NativeInstall(
	cloneDir: string,
	out: string
): { ok: true; out: string; notes: D7Notes } | { ok: false; why: string } {
	const plan = d7Plan(cloneDir);
	const done = () => ({
		ok: true as const,
		out,
		notes: d7Notes(
			existsSync(join(out, 'install.log'))
				? readFileSync(join(out, 'install.log'), 'utf8')
				: ''
		)
	});
	if (existsSync(join(out, 'extensions.json'))) return done();
	if (existsSync(join(out, 'site')))
		renameSync(join(out, 'site'), join(out, `site.failed-${Date.now()}`));
	mkdirSync(out, { recursive: true });
	spawnSync('docker', ['build', '-q', '-t', IMAGE, nativeDir()], { encoding: 'utf8' });
	const ran = spawnSync(
		'docker',
		[
			'run',
			'--rm',
			...mounts(out, cloneDir),
			'-e',
			`PROFILE=${plan.profile}`,
			...('prebuilt' in plan
				? ['-e', 'PREBUILT=1']
				: ['-e', `CORE_MAKE=${plan.coreMake}`, '-e', `CONTRIB_MAKE=${plan.contribMake}`]),
			IMAGE,
			'bash',
			'/d7/install.sh'
		],
		{ encoding: 'utf8', timeout: 60 * 60_000, maxBuffer: 64 * 1024 * 1024 }
	);
	if (ran.status === 0 && existsSync(join(out, 'extensions.json'))) return done();
	const log = join(out, 'install.log');
	const lines = (existsSync(log) ? readFileSync(log, 'utf8') : `${ran.stdout}\n${ran.stderr}`)
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);
	const error = lines.filter((l) => /\[error\]|error|exception|Fatal/i.test(l)).slice(-3);
	return {
		ok: false,
		why: `native install of Drupal 7 ${plan.profile} failed: ${(error.length > 0 ? error : lines.slice(-3)).join(' | ')}`.slice(
			0,
			700
		)
	};
}

/** serves the installed site in the container and reads its front page and admin pages */
export function d7Verify(
	cloneDir: string,
	out: string
): Record<string, { status: number; bytes: number; title: string }> | undefined {
	const ran = spawnSync(
		'docker',
		['run', '--rm', ...mounts(out, cloneDir), IMAGE, 'bash', '/d7/verify.sh'],
		{ encoding: 'utf8', timeout: 10 * 60_000 }
	);
	const file = join(out, 'verify.json');
	if (ran.status !== 0 || !existsSync(file)) return undefined;
	return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Copies the profile's tree with an `.info.yml` beside every `.info`, with anachron's own script.
 * The output directory is replaced, so a run after a failed one starts clean.
 */
export function d7Convert(
	anachron: string,
	out: string,
	profile: string,
	into: string,
	extraArgs: readonly string[] = []
): { converted: Converted[]; movedModules?: MovedModule[] } {
	const script = join(anachron, 'bin', 'convert-info.php');
	if (!existsSync(script))
		throw new Error(`${script} is missing; is ${anachron} an anachron checkout?`);
	rmSync(into, { recursive: true, force: true });
	const run = spawnSync(
		'php',
		[script, join(out, 'site', 'profiles', profile), into, ...extraArgs],
		{ encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }
	);
	if (run.status !== 0)
		throw new Error(
			`info conversion exited ${run.status}: ${(run.stderr || run.stdout).slice(0, 300)}`
		);
	return JSON.parse(run.stdout) as { converted: Converted[]; movedModules?: MovedModule[] };
}

/**
 * The arguments that make `convert-info.php` rename the modules that collide with Drupal 11 core:
 * the flag and one collisions file per aliased directory, from anachron's own scripts. The core
 * symbols are the Drupal 11 tree's, read once into `work` and kept for the next fixture.
 */
export function collisionArgs(
	anachron: string,
	drupalRoot: string,
	profileDir: string,
	work: string
): string[] {
	const aliases = aliasTable(
		readFileSync(join(anachron, 'src', 'Drupal', 'Extension', 'ModuleAliases.php'), 'utf8')
	);
	const files = (readdirSync(profileDir, { recursive: true }) as string[]).filter(
		(f) => !f.split('/').includes('.git')
	);
	const directories = aliasedDirectories(files, aliases);
	if (directories.length === 0) return [];
	mkdirSync(work, { recursive: true });
	const symbols = join(work, 'core-symbols.json');
	if (!existsSync(symbols)) {
		const made = spawnSync(
			'php',
			[join(anachron, 'scripts', 'inventory', 'symbols.php'), join(drupalRoot, 'core')],
			{ encoding: 'utf8', timeout: 300_000, maxBuffer: 256 * 1024 * 1024 }
		);
		if (made.status !== 0)
			throw new Error(`core symbols exited ${made.status}: ${made.stderr.slice(0, 300)}`);
		writeFileSync(symbols, made.stdout);
	}
	const args = ['--rename-core-collisions'];
	for (const { dir, named } of directories) {
		const run = spawnSync(
			'bun',
			[join(anachron, 'scripts', 'core-collisions.ts'), join(profileDir, dir), symbols],
			{ encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }
		);
		if (run.status !== 0)
			throw new Error(
				`collisions of ${dir} exited ${run.status}: ${run.stderr.slice(0, 300)}`
			);
		const tsv = join(work, `collisions-${named}.tsv`);
		writeFileSync(tsv, run.stdout);
		args.push(`--collisions=${named}=${tsv}`);
	}
	return args;
}

/** a row that tests the enable step and is scored by the render that follows it */
export function rowAfterEnables(
	rendered: boolean,
	status: number,
	passed: string,
	failedPrefix: string
): { state: 'inline' | 'unsupported'; note: string } {
	return rendered
		? { state: 'inline', note: passed }
		: { state: 'unsupported', note: `${failedPrefix} answered ${status} afterwards` };
}
