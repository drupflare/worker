import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { type Cms, cmsSelection } from '../cms';
import { readJsonc } from '../release/payload';

/**
 * Packs the cfw_do_sqlite and drupflare modules into assets/driver.json so the Durable Object
 * can write them into MEMFS. Both are read from their SIBLING repositories, which are the source
 * of truth; this repo keeps no copy.
 *
 *   bun scripts/gen/driver-assets.ts
 *
 * The driver is NOT in assets/drupal/core.bin.gz. That pack is
 * generated from the installed site, which uses core's sqlite driver, and
 * regenerating 8 MB of gzip to change one PHP class is the wrong loop. This
 * emits a ~60 KB JSON map instead, keyed by the path the file takes inside the
 * mounted tree.
 */

const repo = new URL('../..', import.meta.url).pathname;
const dest = join(repo, 'assets/driver.json');

/**
 * Where `drupflare/stream-http` is checked out, relative to this repo or absolute.
 *
 * A sibling checkout is the default because that is the developer layout. CI cannot check a second
 * repository out beside the workspace -- `actions/checkout` writes inside it -- so the workflow
 * clones to `.siblings/stream-http` and points this at it.
 */
const STREAM_HTTP_SRC = process.env.STREAM_HTTP_SRC ?? '../stream-http/src';

/**
 * Where the two Drupal modules are checked out.
 *
 * THE SIBLING IS THE SOURCE OF TRUTH, and these used to be copies under `drupal/`. That directory
 * was untracked, was what the packer read, and had already drifted: `CircuitBreaker.php` lost a
 * docblock the shipping copy still carried, and the test copies sat 8 assertions behind
 * (`bun run test:health` gave 169 against the sibling's 177) with nothing reporting it --
 * `driver-pack.spec.ts` guards the pack against `drupal/`, never `drupal/` against the siblings.
 *
 * The stream-http entry below already said why: "a fourth copy is what created the drift". The two
 * modules that matter simply had not been moved onto that pattern.
 */
const DRUPFLARE_SRC = process.env.DRUPFLARE_SRC ?? '../drupflare';
const ROM_SRC = process.env.ROM_SRC ?? '../rom';

/**
 * What a module contributes to the mounted tree.
 *
 * An allow-list, because a module REPO carries far more than a module: `tests/`, `node_modules/`,
 * `vendor/`, `composer.json`, phpdoc scripts and a `coverage/` directory. Copying a checkout
 * wholesale would ship all of it into a 3 MiB bundle. `drupal/` happened to hold only the module
 * files, which is exactly what made it look like a safe input.
 *
 * The files a module REPO contributes to the mounted tree.
 *
 * An allow-list rather than a walk, because these are whole repository checkouts: walking one
 * wholesale reaches `node_modules/`, `vendor/` and `coverage/`, every one of which contains `.php`.
 *
 * `.routing.yml` and `.permissions.yml` joined the list when `drupflare` grew an admin route. A
 * route defined in a file the packer does not carry is a 404 on every deployed site while every
 * local test passes, which is the same class of failure as a shim inside a dead guard.
 */
const MODULE_PARTS = [
	'src',
	'.info.yml',
	'.install',
	'.module',
	'.services.yml',
	'.routing.yml',
	'.permissions.yml',
	'.links.menu.yml',
	// AND THE TASK LINKS, which are the TABS. `.links.menu.yml` was here and this was not, so the
	// Settings and Code Delivery routes packed and resolved while the tabs leading to them were
	// absent from every deployed site -- the modules page rendered its usual two tabs and the
	// feature looked unbuilt. Exactly the failure the note above this list describes, one file over.
	'.links.task.yml',
	'.links.action.yml',
	// the library a render attaches; without it the module's css and js never load
	'.libraries.yml',
	// `help_topics` joined it when the module grew one. A topic Drupal cannot read is a help page
	// that is absent on every deployed site and present in every checkout
	'help_topics'
] as const;

/**
 * One module in a pack: its checkout, its mount, the parts it carries and the subtrees it leaves out.
 *
 * `skip` entries are paths from the checkout root, matched as directory prefixes on a path-segment
 * boundary, so `src/Wp` skips `src/Wp/db.php` and keeps `src/Wpx/a.php`.
 *
 * @internal
 */
export interface ModuleRow {
	/** the checkout, relative to this repo or absolute */
	src: string;
	/** where it lands in the mounted tree */
	mount: string;
	/** the files a repository checkout contributes; the whole directory when absent */
	parts?: readonly string[];
	/** subtrees under the checkout that are never packed */
	skip?: readonly string[];
}

/**
 * Every host-side module, and where it lands in the mounted tree.
 *
 * drupflare rides in the same asset as the driver: it mounts
 * through the same mechanism, so adding it here costs no new asset, no new
 * subrequest at boot and no deploy change. The settings.php override in
 * src/site-do.js points a PSR-4 root at each of these paths.
 */
export const MODULES: ModuleRow[] = [
	// `parts` because these two are now whole REPOSITORY checkouts rather than the module-shaped
	// copies that used to sit under drupal/. Without it the walk would reach node_modules/, vendor/
	// and coverage/, every one of which contains .php
	// `skip` names code under src/ that another CMS loads, so it never reaches a Drupal site
	{ src: ROM_SRC, mount: 'modules/custom/cfw_do_sqlite', parts: MODULE_PARTS, skip: ['src/Sql'] },
	{
		src: DRUPFLARE_SRC,
		mount: 'modules/custom/drupflare',
		parts: MODULE_PARTS,
		skip: ['src/Wp', 'src/Joomla']
	},
	// drupflare/stream-http, read from the SIBLING REPO rather than copied under drupal/.
	//
	// Composer never runs on the edge, so a `require` in drupflare's composer.json ships nothing
	// -- the packed tree IS the vendor directory. Mounting the package here is what turns that
	// dependency from a manifest line into code that loads.
	//
	// Read from ../stream-http. Vendoring a copy under drupal/ would recreate exactly
	// the duplication this replaced: the module's own HttpsStreamWrapper WAS a second copy of
	// this file and drifted from it, so a sibling checkout is the input here.
	{ src: STREAM_HTTP_SRC, mount: 'libraries/drupflare-stream-http/src' }
];

/**
 * The framework-neutral shim classes a WordPress object loads: the request park, the gd and exif
 * stand-ins and what they report through. They keep the namespace they have in the Drupal module,
 * so the same files serve both packs, and the host plugin's loader maps exactly these names.
 */
export const SHIM_CLASSES = [
	'Degradation.php',
	'Host.php',
	'Http/Park.php',
	'Http/ParkSession.php',
	'Shim/Exif.php',
	'Shim/Gd.php',
	'Shim/GdImage.php'
] as const;

/**
 * The WordPress drop-in, bridge and host plugin, read from the same sibling that Drupal skips them in.
 *
 * `db.php` and `Bridge.php` sit side by side because the drop-in requires the bridge by `__DIR__`.
 * The plugin directory mounts where WordPress loads must-use plugins from, and its siblings stay
 * under `drupflare-host/` because WordPress runs every top-level file there as a plugin.
 */
export const WORDPRESS_MODULES: ModuleRow[] = [
	{ src: `${DRUPFLARE_SRC}/src/Wp`, mount: 'wp-content', parts: ['db.php', 'Bridge.php'] },
	{ src: `${DRUPFLARE_SRC}/src/Wp/mu`, mount: 'wp-content/mu-plugins' },
	{
		src: `${DRUPFLARE_SRC}/src`,
		mount: 'wp-content/mu-plugins/drupflare-host/lib',
		parts: SHIM_CLASSES
	}
];

/** the curl shim and the park and fallback it reaches; Joomla's HttpFactory picks curl first */
const JOOMLA_CURL_CLASSES = [
	'Http/CachedFetchHandler.php',
	'Http/ParkFetchHandler.php',
	'Queue/CfwDeferredHttp.php',
	'Shim/CurlShim.php',
	'Shim/ShimRefusal.php',
	'Shim/ShimRegistry.php',
	'StreamWrapper/HttpsStreamWrapper.php'
] as const;

/**
 * The Joomla database driver, the bridge it talks through and the shim classes, under `cfw/`.
 *
 * `Joomla/autoload.php` finds the bridge at `../Wp` by directory, so the two keep their names and
 * stay siblings. Nothing lands inside Joomla's own tree, which the tree pack owns. The stream-http
 * package mounts at `cfw/stream-http`, where `request.php` registers its namespace.
 */
export const JOOMLA_MODULES: ModuleRow[] = [
	{ src: `${DRUPFLARE_SRC}/src/Joomla`, mount: 'cfw/Joomla' },
	{ src: `${DRUPFLARE_SRC}/src/Wp`, mount: 'cfw/Wp', parts: ['Bridge.php'] },
	{
		src: `${DRUPFLARE_SRC}/src`,
		mount: 'cfw/lib',
		parts: [...SHIM_CLASSES, ...JOOMLA_CURL_CLASSES]
	},
	{ src: STREAM_HTTP_SRC, mount: 'cfw/stream-http' }
];

/** the module set each CMS packs */
const CMS_MODULES: Partial<Record<Cms, ModuleRow[]>> = {
	drupal: MODULES,
	wordpress: WORDPRESS_MODULES,
	joomla: JOOMLA_MODULES
};

/**
 * Where a CMS's pack and digest are written. Drupal keeps the paths the edge reads; the others
 * write the pack under `assets/<cms>/` and the digest module under `src/<cms>/`.
 *
 * @internal
 */
export function driverOutputPaths(cms: Cms): { asset: string; digest: string } {
	if (cms === 'drupal') {
		return {
			asset: join(repo, 'assets/driver.json'),
			digest: join(repo, 'src/ops/driver-digest.ts')
		};
	}
	return {
		asset: join(repo, `assets/${cms}/driver.json`),
		digest: join(repo, `src/${cms}/driver-digest.ts`)
	};
}

function moduleSet(cms: Cms): ModuleRow[] {
	const set = CMS_MODULES[cmsSelection(cms)];
	if (set === undefined) throw new Error(`CMS=${cms} has no module set to pack yet`);
	return set;
}

/**
 * The CMS this build packs: `CMS` from the environment, else the shipping config's var.
 *
 * @internal
 */
export function buildCms(env: string | undefined = process.env.CMS): Cms {
	const vars = readJsonc(join(repo, 'wrangler.jsonc'))['vars'] as
		Record<string, unknown> | undefined;
	return cmsSelection(env ?? vars?.['CMS']);
}

/** the PSR-4 roots the packed tree needs, since composer's autoloader is not there to build them */
export const PACKED_PSR4 = [
	{ prefix: 'Drupal\\cfw_do_sqlite\\', path: 'modules/custom/cfw_do_sqlite/src/' },
	{ prefix: 'Drupal\\drupflare\\', path: 'modules/custom/drupflare/src/' },
	{ prefix: 'Drupflare\\StreamHttp\\', path: 'libraries/drupflare-stream-http/src/' }
] as const;

async function walk(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await walk(full)));
		// `.module` and `.install` are PHP too, and they are the ONLY place a stream wrapper can be
		// registered early enough -- ModuleHandler::loadAll() includes them from preHandle(), three
		// lines before the kernel registers its own wrappers. Packing only .php/.yml meant the
		// module-owned registration path shipped nowhere.
		// `.twig` is here for `help_topics/`, whose topics are Twig with YAML front matter. Nothing
		// else in these modules ships a template, so this does not widen the pack in practice
		else if (/\.(php|yml|module|install|twig)$/.test(entry.name)) out.push(full);
	}
	return out;
}

/**
 * Builds the packed map from the modules on disk, without writing it.
 *
 * Exported so `tests/node/pack/driver-pack.spec.ts` can detect a STALE `assets/driver.json` by
 * rebuilding and comparing. That copy is the one the edge executes, and it had gone silently stale
 * twice: once after a formatting pass, and again when
 * drupflare grew its Health and Ops layers. Sharing this function is what makes the check
 * and the generator unable to disagree.
 *
 * @internal
 */
export async function buildDriverAssets(
	cms: Cms = buildCms(),
	modules: ModuleRow[] = moduleSet(cms)
): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const { src, mount, parts, skip = [] } of modules) {
		// resolve, not join: the sibling paths may be absolute
		const from = resolve(repo, src);
		// a suffix like `.info.yml` names `<machine name>.info.yml`, and the machine name comes from
		// the MOUNT rather than the repo directory: `../rom` provides `cfw_do_sqlite`, so deriving it
		// from the checkout would look for `rom.info.yml` and silently pack a module with no info file
		const machineName = basename(mount);
		const roots = parts
			? parts.map((part) =>
					part.startsWith('.') ? join(from, `${machineName}${part}`) : join(from, part)
				)
			: [from];
		const found: string[] = [];
		for (const root of roots) {
			if (!existsSync(root)) continue;
			found.push(...(statSync(root).isDirectory() ? await walk(root) : [root]));
		}
		if (found.length === 0) {
			throw new Error(
				`no module files under ${from}. The siblings are the source of truth for these ` +
					`modules; check out drupflare/drupflare and drupflare/rom beside this repo, or ` +
					`set DRUPFLARE_SRC / ROM_SRC.`
			);
		}
		for (const path of found.sort()) {
			const rel = relative(from, path);
			if (skip.some((dir) => rel.startsWith(`${dir}/`))) continue;
			// the test fixtures and runner are host-side only; the FakeHost would shadow
			// nothing but it has no business in a deployed tree
			if (rel.startsWith('tests/')) continue;
			// stubs/ declares extension functions for static analysis. Packing it would redeclare
			// vrzno_env() against the real extension and fatal during boot, before serving a byte
			if (rel.startsWith('stubs/')) continue;
			files[`${mount}/${rel}`] = await readFile(path, 'utf8');
		}
	}
	return files;
}

/** the exact bytes that belong in assets/driver.json for the current tree */
export function serialiseDriverAssets(files: Record<string, string>): string {
	return JSON.stringify(files);
}

/**
 * The identity of the packed driver, which nothing else in the runtime carries.
 *
 * `DrupalKernel::getContainerCacheKey()` is composer's `VERSIONS_HASH` plus the PHP version and the
 * OS, and none of those moves when a sibling module changes. So a `#[Hook]` class added after the
 * bake compiles into nothing and `hasImplementations()` answers false while the class loads fine.
 * `RECONCILE_STEPS`' container step compares a site's recorded digest against this one and drops the
 * compiled container when they disagree, which makes the next boot rediscover.
 */
export function driverDigest(body: string): string {
	return createHash('sha256').update(body).digest('hex').slice(0, 16);
}

export const DRIVER_ASSET_PATH = dest;
export const DRIVER_DIGEST_PATH = join(repo, 'src/ops/driver-digest.ts');

/**
 * Every route name the packed modules declare.
 *
 * Read from the pack's own `*.routing.yml` entries rather than from a hand-kept list, because the
 * point of it is to catch a route the pack declares and a site's `router` table does not have. A
 * second copy of the names could only ever agree with itself.
 *
 * Top-level YAML keys, which is what a route name is: `RouteCollection` keys on exactly this. The
 * parse is deliberately shallow -- a line at column zero ending in a colon -- because a full YAML
 * reader would be a dependency for a question a regex answers, and a routing file that does not fit
 * that shape is not valid Drupal routing.
 */
export function declaredRouteNames(files: Record<string, string>): string[] {
	const names = new Set<string>();
	for (const [path, body] of Object.entries(files)) {
		if (!path.endsWith('.routing.yml')) continue;
		for (const line of body.split('\n')) {
			const m = /^([A-Za-z0-9_.]+):\s*$/.exec(line);
			if (m?.[1] !== undefined) names.add(m[1]);
		}
	}
	return [...names].sort();
}

/**
 * The `_permission` requirement of every packed route that has one, keyed by route name.
 *
 * Same shallow read as {@link declaredRouteNames}: an indented `_permission:` line belongs to the
 * last route name above it.
 */
export function declaredRoutePermissions(files: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, body] of Object.entries(files)) {
		if (!path.endsWith('.routing.yml')) continue;
		let route: string | undefined;
		for (const line of body.split('\n')) {
			const name = /^([A-Za-z0-9_.]+):\s*$/.exec(line)?.[1];
			if (name !== undefined) route = name;
			const permission = /^\s+_permission:\s*['"]?([^'"]+?)['"]?\s*$/.exec(line)?.[1];
			if (permission !== undefined && route !== undefined) out[route] = permission;
		}
	}
	return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** the exact bytes that belong in src/ops/driver-digest.ts for a given pack */
export function serialiseDriverDigest(
	digest: string,
	routes: readonly string[] = [],
	permissions: Record<string, string> = {}
): string {
	return `/**
 * The packed driver's identity. GENERATED -- run \`bun run assets:driver\` after any change in a
 * sibling; \`tests/node/pack/driver-pack.spec.ts\` fails on drift.
 */
export const DRIVER_DIGEST = '${digest}';

/**
 * The route names the packed modules declare, so a site can be asked whether its router has them.
 *
 * The shipped pack listed drupflare in core.extension and carried NONE of its routes, because the
 * module was enabled into the database before those routes existed and router is a table rather
 * than a cache. The router step in RECONCILE_STEPS compares this list against a site's own rows.
 */
export const DRIVER_ROUTES: readonly string[] = [
${routes.map((r) => `\t'${r}'`).join(',\n')}
];

/**
 * The permission each packed route requires. A router row keeps the requirement it was built with,
 * so a renamed permission reaches an existing site only when the router step sees the difference.
 */
export const DRIVER_ROUTE_PERMISSIONS: Readonly<Record<string, string>> = {
${Object.entries(permissions)
	.map(([r, p]) => `\t'${r}': '${p}'`)
	.join(',\n')}
};
`;
}

/** the exact bytes that belong in a non-Drupal CMS's digest module, which carries no routes */
export function serialiseDigestOnly(digest: string): string {
	return `/**
 * The packed driver's identity. GENERATED -- run \`CMS=<cms> bun run assets:driver\` after any
 * change in a sibling.
 */
export const DRIVER_DIGEST = '${digest}';
`;
}

/**
 * Writes the mounted tree to a real Drupal root, so a NATIVE install can enable these modules.
 *
 * The shipping pack has `drupflare` enabled in `core.extension`, and reproducing that needs the
 * module present where Drupal's extension discovery looks. Nothing put it there: `drupal-src`
 * carries 65 contrib modules and none of the siblings, so `install-site-db.php` could install a
 * site and could not install the driver layer, which is one of the three deltas that had no
 * producer.
 *
 * Through the same map the pack is built from rather than a second copy of the allow-list. A fourth
 * copy of these modules is what created the drift `drupal/` was deleted for; the mount points and
 * the `tests/` and `stubs/` exclusions have to be the packer's, not a paraphrase of them.
 *
 * @returns the paths written, relative to `root`.
 */
export async function writeDriverTree(root: string): Promise<string[]> {
	const files = await buildDriverAssets();
	const written: string[] = [];
	// EVERY MOUNTED MODULE DIRECTORY IS CLEARED FIRST, because this writes into a tree CI caches.
	// `writeFile` replaces the files it knows about and leaves behind anything the previous mount
	// wrote that this one no longer has -- a class the autoloader still finds, at a path no sibling
	// produces. The pack lane mounts into `drupal-src`, whose cache key is the Drupal version alone,
	// so that residue survives a sibling bump and is baked into the from-source pack.
	const roots = new Set(
		Object.keys(files)
			.map((rel) => rel.split('/').slice(0, 3).join('/'))
			.filter((dir) => dir.startsWith('modules/'))
	);
	for (const dir of roots) await rm(join(root, dir), { recursive: true, force: true });
	for (const [rel, body] of Object.entries(files)) {
		const target = join(root, rel);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, body);
		written.push(rel);
	}
	return written.sort();
}

// only write when run as a script, so importing this for the staleness check has no side effect
if (import.meta.main) {
	const to = process.argv.find((a: string) => a.startsWith('--to='))?.slice('--to='.length);
	if (to !== undefined) {
		const written = await writeDriverTree(to);
		console.log(JSON.stringify({ root: to, files: written.length }, null, 2));
		process.exit(0);
	}
	const cms = buildCms();
	const out = driverOutputPaths(cms);
	const files = await buildDriverAssets(cms);
	const body = serialiseDriverAssets(files);
	await mkdir(dirname(out.asset), { recursive: true });
	await writeFile(out.asset, body);
	const digest = driverDigest(body);
	const routes = declaredRouteNames(files);
	await mkdir(dirname(out.digest), { recursive: true });
	await writeFile(
		out.digest,
		cms === 'drupal'
			? serialiseDriverDigest(digest, routes, declaredRoutePermissions(files))
			: serialiseDigestOnly(digest)
	);
	const bytes = Object.values(files).reduce((n, s) => n + s.length, 0);
	console.log(
		JSON.stringify(
			{
				files: Object.keys(files).length,
				sourceBytes: bytes,
				digest,
				routes: routes.length,
				dest: out.asset
			},
			null,
			2
		)
	);
}
