/**
 * Applies a lock's `drupal/core` patches. Core ships in the pack, so each file a patch changes is
 * read at the upstream version, patched, rewritten the way the pack rewrites core for this runtime,
 * and stored as a site file, which mounts over the packed copy.
 *
 * @module
 */

import { applyPatch, parseUnifiedDiff, stripPath } from '@drupflare/buildsmith/archive';
import { splitByFile } from './package-install';

const TESTS = /(^|\/)tests\//;
/** served from the deployment's shared static assets, so a site's own copy is never read */
const STATIC = /\.(css|js|map|svg|png|gif|jpe?g|webp|woff2?)$/;

/** paths under `core/`; the pack ports these to the synchronous Fiber stand-in */
const FIBER_SITES: ReadonlySet<string> = new Set([
	'lib/Drupal/Core/Render/Renderer.php',
	'lib/Drupal/Core/Session/AccessPolicyProcessor.php',
	'lib/Drupal/Core/Field/Plugin/Field/FieldType/EntityReferenceItemBase.php',
	'modules/language/src/ConfigurableLanguageManager.php',
	'modules/big_pipe/src/Render/BigPipe.php'
]);
const BATCH = 'includes/batch.inc';
const INPUT_REQUIRED = 'modules/views/src/Plugin/views/exposed_form/InputRequired.php';
const PAGE_CONTEXT = 'modules/navigation/src/Plugin/TopBarItem/PageContext.php';
const CUF_DIRS = /^(lib|modules)\/.*\.php$/;
const CUF_CALL = /(^|[^\\\w>$:])(call_user_func(?:_array)?)\(/g;
const CUF_COMMENT = /^\s*(\*|\/\/|#|\/\*)/;
const PAGE_ANCHOR =
	'    if (!$entity = $this->entityRouteHelper->getContentEntityFromRoute()) {\n      return $build;\n    }\n';
const PAGE_TAGS = "    $build['#cache']['tags'] = $entity->getCacheTags();\n";

export type CorePatched =
	| {
			ok: true;
			files: Map<string, string>;
			changed: string[];
			unserved: string[];
			notNeeded: string[];
	  }
	| { ok: false; reason: string };

/**
 * One patch over the core files changed so far, keyed by path under `core/`. Test files are left
 * out, since the pack carries none, and come back in `notNeeded`; static files come back in `unserved`.
 * `files` holds the patched upstream text; `packRewrite` is applied to it when a file is stored.
 *
 * @param read the upstream version of a core file, or undefined when it has none
 */
export async function applyCorePatch(
	working: ReadonlyMap<string, string>,
	text: string,
	depth: number,
	read: (path: string) => Promise<string | undefined>
): Promise<CorePatched> {
	const parsed = parseUnifiedDiff(text);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const files = new Map(working);
	const unserved: string[] = [];
	const notNeeded: string[] = [];
	const runs = (path: string) => !TESTS.test(path) && !STATIC.test(path);
	try {
		for (const file of parsed.files) {
			const strip = file.bare ? 0 : depth;
			const before = file.oldPath === null ? null : stripPath(file.oldPath, strip);
			const path =
				file.newPath === null ? (before as string) : stripPath(file.newPath, strip);
			if (TESTS.test(path)) {
				notNeeded.push(`core/${path}`);
				continue;
			}
			if (STATIC.test(path)) {
				unserved.push(`core/${path}`);
				continue;
			}
			if (file.newPath === null || (before !== null && before !== path)) {
				return { ok: false, reason: `core/${before} cannot be removed from the pack` };
			}
			if (before !== null && !files.has(before)) {
				const shipped = await read(before);
				if (shipped !== undefined) files.set(before, shipped);
			}
		}
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	}
	const kept = splitByFile(text, depth)
		.filter((piece) => piece.path === undefined || runs(piece.path))
		.map((piece) => piece.text)
		.join('');
	const got =
		kept === ''
			? { ok: true as const, files, changed: [] as string[] }
			: applyPatch(files, kept, depth);
	if (!got.ok) return { ok: false, reason: got.reason };
	try {
		for (const path of got.changed) {
			if (!runs(path)) continue;
			packRewrite(path, got.files.get(path) as string);
		}
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	}
	return { ok: true, files: got.files, changed: got.changed, unserved, notNeeded };
}

/**
 * The edits the pack makes to a core file for this runtime, in the pack's order. This mirrors
 * `patchOne` in buildsmith's `src/cms/drupal/core-patches.ts`; keep the two in step. Throws when an
 * anchor the rewrite edits is no longer in the file, so a patch that moved it fails by name.
 *
 * @param path the path under `core/`
 */
export function packRewrite(path: string, source: string): string {
	let out = source;
	if (FIBER_SITES.has(path)) {
		// emscripten has no ucontext, so a real Fiber aborts the interpreter
		out = out
			.replaceAll('new \\Fiber(', 'new \\PhpWasmSyncFiber(')
			.replaceAll('\\Fiber::getCurrent()', '\\PhpWasmSyncFiber::getCurrent()')
			.replaceAll('\\Fiber::suspend(', '\\PhpWasmSyncFiber::suspend(');
	}
	if (path === BATCH && !out.includes('cfw_batch_yield')) {
		out = anchored(
			path,
			out,
			"Timer::start('batch_processing');",
			(line) => `${line}\n    $cfw_batch_ops = 0;`
		);
		out = anchored(
			path,
			out,
			"if ($batch['progressive'] && Timer::read('batch_processing') > 1000) {",
			() =>
				"if ($batch['progressive'] && (Timer::read('batch_processing') > 1000 || (function_exists('cfw_batch_yield') && cfw_batch_yield(++$cfw_batch_ops)))) {"
		);
	}
	// the function static outlives the request and is shared by every view in it
	const staticCache = 'static $cache = NULL;';
	if (path === INPUT_REQUIRED && (out.includes(staticCache) || !out.includes('$cache = NULL;'))) {
		out = anchored(path, out, staticCache, () => '$cache = NULL;');
	}
	if (path === PAGE_CONTEXT && !out.includes(PAGE_TAGS)) {
		out = anchored(path, out, PAGE_ANCHOR, (anchor) => anchor + PAGE_TAGS);
	}
	// an unqualified call in a namespace leaves a C frame, and the interrupt park refuses under one
	if (CUF_DIRS.test(path) && /^namespace\s/m.test(out) && out.includes('call_user_func')) {
		out = out
			.split('\n')
			.map((line) => (CUF_COMMENT.test(line) ? line : line.replace(CUF_CALL, '$1\\$2(')))
			.join('\n');
	}
	return out;
}

/** `source` with one anchor rewritten; an anchor that moved fails rather than rewriting nothing */
function anchored(
	path: string,
	source: string,
	anchor: string,
	next: (match: string) => string
): string {
	if (!source.includes(anchor)) {
		throw new Error(`the code the pack rewrites moved in core/${path}`);
	}
	// a replacer function, so the php variables in the new text are not read as group references
	return source.replace(anchor, next);
}
