import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Patches Drupal for the wasm runtime. Idempotent.
 *
 *   node drupal/patch.mjs <drupal-root>
 *
 * These are the concrete "Drupal needs changes to run here" items.
 *
 * Fibers are the big one. Drupal 11 uses `new \Fiber()` in five places to
 * interleave placeholder rendering and contain account switching. PHP builds
 * Fibers on ucontext when configured with --disable-fiber-asm (which php-wasm
 * sets), and emscripten provides no ucontext, so the first Fiber aborts the
 * whole runtime with:
 *
 *   Aborted(missing function: getcontext)
 *
 * Rather than rewrite five call sites by hand, swap the class for a
 * synchronous stand-in with the same surface. Every call site follows the same
 * shape -- construct, start, resume while not terminated, getReturn -- so a
 * stand-in that runs eagerly on start() and reports itself terminated satisfies
 * all of them. Output is identical; only the interleaving is lost, which buys
 * nothing in a single-threaded isolate with no async I/O.
 *
 * PhpWasmSyncFiber is defined by the runtime before Drupal loads (see
 * src/drupal-boot.js), so nothing needs to be autoloadable.
 *
 * The second patch pins the `twig` PHP-code bin to plain `FileStorage`, which is what makes a
 * precompiled Twig cache reachable at all. The default `MTimeProtectedFileStorage` builds the
 * filename from `hmacBase64($key, $hash_salt . filemtime($containing_directory))`
 * (core/lib/Drupal/Component/PhpStorage/MTimeProtectedFastFileStorage.php:135), and a MEMFS
 * directory's mtime is whenever the mount created it -- so no build step can predict the name and
 * every shipped file is invisible. Nothing looks wrong; Drupal just recompiles.
 *
 * The protection this drops guards against an attacker replacing a file on disk. The tree here is
 * a per-isolate MEMFS inflated from an immutable pack with no upload path into it, so there is
 * nothing for it to protect. Drupal documents this exact configuration -- see the note about
 * read-only PHPStorage and generating templates in a build step on
 * `Drupal\Core\Template\TwigEnvironment::renderInline()`.
 */

const root = process.argv[2];
if (!root) {
	console.error('usage: drupal/patch.mjs <drupal-root>');
	process.exit(1);
}

const applied = [];
const skipped = [];

const FIBER_SITES = [
	'core/lib/Drupal/Core/Render/Renderer.php',
	'core/lib/Drupal/Core/Session/AccessPolicyProcessor.php',
	'core/lib/Drupal/Core/Field/Plugin/Field/FieldType/EntityReferenceItemBase.php',
	'core/modules/language/src/ConfigurableLanguageManager.php',
	'core/modules/big_pipe/src/Render/BigPipe.php'
];

for (const rel of FIBER_SITES) {
	const path = join(root, rel);
	let src;
	try {
		src = await readFile(path, 'utf8');
	} catch {
		skipped.push(`${rel} (not present)`);
		continue;
	}

	const before = src;

	// constructor -> sync stand-in
	src = src.replaceAll('new \\Fiber(', 'new \\PhpWasmSyncFiber(');
	// getCurrent() must report "not inside a fiber" so suspend branches are skipped
	src = src.replaceAll('\\Fiber::getCurrent()', '\\PhpWasmSyncFiber::getCurrent()');
	src = src.replaceAll('\\Fiber::suspend(', '\\PhpWasmSyncFiber::suspend(');

	if (src === before) {
		skipped.push(`${rel} (no Fiber usage -- already patched?)`);
		continue;
	}
	await writeFile(path, src);
	applied.push(rel);
}

// #region batch yield
// _batch_process() yields only after Timer::read('batch_processing') passes 1000 ms, and the
// clock reads 0 inside a run, so every progressive batch ran to completion in one invocation.
// cfw_batch_yield() (src/drupal/standin-fix.ts) adds an operation count and the host's memory
// verdict; a native bake has no such function and keeps core's behaviour
const BATCH = 'core/includes/batch.inc';
const BATCH_TIMER = "Timer::start('batch_processing');";
const BATCH_CHECK = "if ($batch['progressive'] && Timer::read('batch_processing') > 1000) {";
const BATCH_PATCHED =
	"if ($batch['progressive'] && (Timer::read('batch_processing') > 1000 || (function_exists('cfw_batch_yield') && cfw_batch_yield(++$cfw_batch_ops)))) {";

{
	const path = join(root, BATCH);
	try {
		const src = await readFile(path, 'utf8');
		if (src.includes('cfw_batch_yield')) {
			skipped.push(`${BATCH} (batch yield already patched)`);
		} else if (!src.includes(BATCH_TIMER) || !src.includes(BATCH_CHECK)) {
			// a core release that reshaped the loop must fail the build, not ship a batch that never yields
			throw new Error(`${BATCH}: the yield condition moved; update scripts/drupal/patch.mjs`);
		} else {
			await writeFile(
				path,
				src
					.replace(BATCH_TIMER, `${BATCH_TIMER}\n    $cfw_batch_ops = 0;`)
					.replace(BATCH_CHECK, BATCH_PATCHED)
			);
			applied.push(`${BATCH} (yield on operation count or memory)`);
		}
	} catch (e) {
		if (e instanceof Error && e.message.includes('update scripts/drupal/patch.mjs')) throw e;
		skipped.push(`${BATCH} (not present)`);
	}
}
// #endregion

// #region guzzle's default handler
// a Guzzle client built with no handler (an SDK, a flysystem adapter) calls chooseHandler(), which
// picks a curl or stream handler neither of which can answer here. cfw_guzzle_handler()
// (src/drupal/standin-fix.ts) returns the transport the drupflare module installed for
// Drupal::httpClient(); a native bake has no such function and keeps Guzzle's choice
const GUZZLE = 'vendor/guzzlehttp/guzzle/src/Utils.php';
const GUZZLE_SIGNATURE = /(public static function chooseHandler\([^)]*\): callable\s*\{)/;
const GUZZLE_HOOK = `$1
        if (\\function_exists('cfw_guzzle_handler') && ($cfw = \\cfw_guzzle_handler()) !== null) {
            return $cfw;
        }`;

{
	const path = join(root, GUZZLE);
	let src = null;
	try {
		src = await readFile(path, 'utf8');
	} catch {
		skipped.push(`${GUZZLE} (not present)`);
	}
	if (src !== null) {
		if (src.includes('cfw_guzzle_handler')) {
			skipped.push(`${GUZZLE} (default handler already patched)`);
		} else if (!GUZZLE_SIGNATURE.test(src)) {
			throw new Error(`${GUZZLE}: chooseHandler() moved; update scripts/drupal/patch.mjs`);
		} else {
			await writeFile(path, src.replace(GUZZLE_SIGNATURE, GUZZLE_HOOK));
			applied.push(`${GUZZLE} (default handler -> drupflare transport)`);
		}
	}
}
// #endregion

// #region input required static
// the function static in exposedFilterApplied() outlives the request and is shared by every
// view in one request; a local is computed per call, which is all the method needs.
const INPUT_REQUIRED = 'core/modules/views/src/Plugin/views/exposed_form/InputRequired.php';
const INPUT_REQUIRED_STATIC = 'static $cache = NULL;';
const INPUT_REQUIRED_LOCAL = '$cache = NULL;';

{
	const path = join(root, INPUT_REQUIRED);
	let src = null;
	try {
		src = await readFile(path, 'utf8');
	} catch {
		skipped.push(`${INPUT_REQUIRED} (not present)`);
	}
	if (src !== null) {
		// the static is tested first: the local is a substring of it
		if (src.includes(INPUT_REQUIRED_STATIC)) {
			await writeFile(path, src.replace(INPUT_REQUIRED_STATIC, INPUT_REQUIRED_LOCAL));
			applied.push(`${INPUT_REQUIRED} (function static -> per-call local)`);
		} else if (src.includes(INPUT_REQUIRED_LOCAL)) {
			skipped.push(`${INPUT_REQUIRED} (static already removed)`);
		} else {
			throw new Error(
				`${INPUT_REQUIRED}: exposedFilterApplied() moved; update scripts/drupal/patch.mjs`
			);
		}
	}
}
// #endregion

// #region top bar page context tags
// the top bar is stored permanently under the route context and PageContext names no tag, so a
// title edit never reached the label; the entity's own tags are what a save invalidates
const PAGE_CONTEXT = 'core/modules/navigation/src/Plugin/TopBarItem/PageContext.php';
const PAGE_CONTEXT_ANCHOR =
	'    if (!$entity = $this->entityRouteHelper->getContentEntityFromRoute()) {\n      return $build;\n    }\n';
const PAGE_CONTEXT_TAGS = "    $build['#cache']['tags'] = $entity->getCacheTags();\n";

{
	const path = join(root, PAGE_CONTEXT);
	let src = null;
	try {
		src = await readFile(path, 'utf8');
	} catch {
		skipped.push(`${PAGE_CONTEXT} (not present)`);
	}
	if (src !== null) {
		if (src.includes(PAGE_CONTEXT_TAGS)) {
			skipped.push(`${PAGE_CONTEXT} (entity cache tags already added)`);
		} else if (!src.includes(PAGE_CONTEXT_ANCHOR)) {
			throw new Error(`${PAGE_CONTEXT}: build() moved; update scripts/drupal/patch.mjs`);
		} else {
			await writeFile(
				path,
				src.replace(PAGE_CONTEXT_ANCHOR, PAGE_CONTEXT_ANCHOR + PAGE_CONTEXT_TAGS)
			);
			applied.push(`${PAGE_CONTEXT} (entity cache tags on the title)`);
		}
	}
}
// #endregion

// #region twig php storage
const SETTINGS = 'sites/default/settings.php';
const TWIG_STORAGE_MARKER = "$settings['php_storage']['twig']";
const TWIG_STORAGE_PATCH = `
// --- appended by scripts/patch-drupal.mjs: reachable precompiled Twig ---
// MTimeProtectedFileStorage names each file after the containing directory's mtime, which in a
// MEMFS mounted from a pack is mount time -- so scripts/bake/twig.php could never predict it and
// every shipped template would be recompiled. FileStorage's path is <dir>/<key> and depends on
// nothing the mount invents. Nothing can overwrite files in this tree, so there is no attacker for
// the mtime check to stop.
$settings['php_storage']['twig']['class'] = 'Drupal\\\\Component\\\\PhpStorage\\\\FileStorage';
`;

{
	const path = join(root, SETTINGS);
	try {
		const src = await readFile(path, 'utf8');
		if (src.includes(TWIG_STORAGE_MARKER)) {
			skipped.push(`${SETTINGS} (twig php_storage already set)`);
		} else {
			// the packed settings.php ships read-only
			await chmod(path, 0o644);
			await writeFile(path, src + TWIG_STORAGE_PATCH);
			applied.push(`${SETTINGS} (twig php_storage -> FileStorage)`);
		}
	} catch {
		skipped.push(`${SETTINGS} (not present)`);
	}
}
// #endregion

// #region the driver library's autoload root
const PSR4_MARKER = 'Drupflare\\\\StreamHttp\\\\';
const PSR4_PATCH = `
// --- appended by scripts/patch-drupal.mjs: the driver library's autoload root ---
// The shipped database has \`drupflare\` in core.extension, and its HttpsStreamWrapper extends the
// packaged Drupflare\\StreamHttp\\HttpsStreamWrapper. Drupal registers a namespace per MODULE and a
// libraries/ directory is not one, so every native kernel booted against this tree fatals on that
// parent class the moment ModuleHandler::loadAll() includes the .module -- bake/twig.php,
// bake/collectors.php and lift/container.ts all did. settings.php is the one place every bootstrap
// reads, which is the same reason the edge registers this root in its own settings override.
// PHP_SAPI === 'cli' GATES THIS TO NATIVE BUILDS, and the gate is the point. This file is PACKED
// and the Durable Object reads it, where the same root is already registered by settings-override.php --
// so an unguarded block makes every edge request pay for a workaround only the bake scripts need.
// Every native consumer here is a CLI script; the runtime is not.
if (PHP_SAPI === 'cli') {
	$library = __DIR__ . '/../../libraries/drupflare-stream-http/src/';
	if (is_dir($library)) {
		$loader = require DRUPAL_ROOT . '/autoload.php';
		if (is_object($loader)) {
			$loader->addPsr4('Drupflare\\\\StreamHttp\\\\', $library);
		}
	}
}
`;

{
	const path = join(root, SETTINGS);
	try {
		const src = await readFile(path, 'utf8');
		if (src.includes(PSR4_MARKER)) {
			skipped.push(`${SETTINGS} (stream-http psr4 already registered)`);
		} else {
			await chmod(path, 0o644);
			await writeFile(path, src + PSR4_PATCH);
			applied.push(`${SETTINGS} (stream-http psr4 root)`);
		}
	} catch {
		skipped.push(`${SETTINGS} (not present, psr4)`);
	}
}
// #endregion

// #region call_user_func in namespaced files
// inside a namespace an unqualified call_user_func() is resolved at run time, so PHP calls the
// internal function and the callee runs under a C frame; the interrupt park refuses every poll
// under one, and a hook body dispatched that way ran 1M to 3.6M polls with no cut. A qualified
// call is compiled to the VM's own user-call opcodes, which leave no C frame and change nothing else
const CUF_DIRS = ['core/lib', 'core/modules'];
const CUF_CALL = /(^|[^\\\w>$:])(call_user_func(?:_array)?)\(/g;
const CUF_COMMENT = /^\s*(\*|\/\/|#|\/\*)/;

let cufSites = 0;

/** qualifies the bare calls in one file's code lines; comment lines are left as written */
function qualifyUserFuncs(src) {
	if (!/^namespace\s/m.test(src)) return src;
	return src
		.split('\n')
		.map((line) =>
			CUF_COMMENT.test(line)
				? line
				: line.replace(CUF_CALL, (_, before, name) => {
						cufSites++;
						return `${before}\\${name}(`;
					})
		)
		.join('\n');
}

async function* phpFiles(dir) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* phpFiles(path);
		else if (entry.name.endsWith('.php')) yield path;
	}
}

{
	let files = 0;
	for (const rel of CUF_DIRS) {
		for await (const path of phpFiles(join(root, rel))) {
			const src = await readFile(path, 'utf8');
			const next = qualifyUserFuncs(src);
			if (next === src) continue;
			await writeFile(path, next);
			files++;
		}
	}
	if (files > 0) applied.push(`call_user_func qualified in ${files} files (${cufSites} calls)`);
	else skipped.push('call_user_func (already qualified or not present)');
}
// #endregion

console.log(JSON.stringify({ applied, skipped }, null, 2));
