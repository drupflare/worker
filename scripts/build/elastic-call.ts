import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PAGE = 65_536;
const MIB = 1_048_576;

/** the shipped interpreter the pass translates, derived by `measure/initial/memory.ts` */
export const ELASTIC_SOURCE = '.interp/php8.5.tuned.wasm';

/** the tuned glue the elastic glue is patched from */
export const ELASTIC_GLUE_SOURCE = '.interp/php8.5-worker.tuned.mjs';

/** what a build writes; the layout JSON sits beside the module for the runtime to read */
export const ELASTIC_OUT = {
	wasm: '.interp/php8.5.elastic-call.wasm',
	layout: '.interp/php8.5.elastic-call.json',
	glue: '.interp/php8.5-worker.elastic.mjs'
} as const;

/** the pin: the bytes the pass must reproduce, and the version of the pass that produced them */
export const ELASTIC_LOCK = 'config/elastic.lock.json';

/** folio's research files the pass is made of; their digest names the pass */
export const PASS_FILES = [
	'elastic-translate.ts',
	'elastic-walk.ts',
	'elastic-elide.ts',
	'elastic-translate-host.ts',
	'elastic-pager-glue.ts'
] as const;

/** the wasm exports the slice and the layout read by name; `cfw_park_*` are PHP functions, not exports */
export const REQUIRED_EXPORTS = [
	'cfw_layout',
	'zend_wasm_slice_arm',
	'zend_wasm_slice_mask',
	'zend_wasm_slice_stat',
	'__instance_signal'
] as const;

/** how the module sits in memory, written beside it for the runtime to read */
export interface ElasticLayout {
	arm: 'call';
	tableBase: number;
	identity: [number, number][];
	heapStart: number;
	frameRuns: [number, number | null][];
	declaredPages: number;
	sourceSha256: string;
	moduleSha256: string;
	sourceBytes: number;
	moduleBytes: number;
	stats?: unknown;
	buildMs?: number;
}

/** a file the lock names by size and digest */
export interface LockedFile {
	path: string;
	bytes: number;
	sha256: string;
}

/** `config/elastic.lock.json` */
export interface ElasticLockFile {
	name: 'drupflare-elastic-pin';
	version: 1;
	arm: 'call';
	source: LockedFile;
	glueSource: LockedFile;
	pass: { repo: string; commit: string; sha256: string };
	module: LockedFile;
	glue: LockedFile;
	exports: number;
}

const sha256 = (bytes: Uint8Array | string): string =>
	createHash('sha256').update(bytes).digest('hex');

/** the folio checkout the pass lives in, or undefined when none is present */
export function folioCheckout(root: string, env = process.env): string | undefined {
	const candidates = [env['FOLIO_SRC'], resolve(root, '..', '..', 'js', 'folio')];
	return candidates.find(
		(dir): dir is string =>
			dir !== undefined && existsSync(join(dir, 'scripts/research/elastic-translate.ts'))
	);
}

/** the digest of the pass: each file's name and bytes, in a fixed order */
export function passDigest(folio: string): string {
	const hash = createHash('sha256');
	for (const name of PASS_FILES) {
		hash.update(name);
		hash.update(readFileSync(join(folio, 'scripts/research', name)));
	}
	return hash.digest('hex');
}

/** the folio commit that last touched a file of the pass, read-only */
export function passCommit(folio: string): string {
	return execFileSync(
		'git',
		[
			'-C',
			folio,
			'log',
			'-1',
			'--format=%h',
			'--',
			...PASS_FILES.map((n) => `scripts/research/${n}`)
		],
		{ encoding: 'utf8' }
	).trim();
}

/** the names a module exports */
export function exportNames(bytes: Uint8Array): Set<string> {
	// workers-types types Module as abstract inside this program, as it does in the other scripts
	const Compiled = WebAssembly.Module as unknown as new (b: BufferSource) => WebAssembly.Module;
	const module = new Compiled(bytes as BufferSource);
	return new Set(WebAssembly.Module.exports(module).map((e) => e.name));
}

/** what `source` exports that `output` does not, and what `output` adds */
export function compareExports(
	source: Uint8Array,
	output: Uint8Array
): { source: number; output: number; missing: string[]; added: string[]; required: string[] } {
	const before = exportNames(source);
	const after = exportNames(output);
	return {
		source: before.size,
		output: after.size,
		missing: [...before].filter((n) => !after.has(n)),
		added: [...after].filter((n) => !before.has(n)),
		required: REQUIRED_EXPORTS.filter((n) => !after.has(n) || !before.has(n))
	};
}

/** the result of one pass over the tuned binary, before anything is written */
export interface ElasticBuild {
	wasm: Uint8Array;
	layout: ElasticLayout;
	glue: string;
}

/** reads the stack top, the first global's initial value, the way the layout is derived from it */
async function stackTop(folio: string, input: Uint8Array): Promise<number> {
	const { binaryen } = await import(join(folio, 'scripts/research/elastic-walk.ts'));
	const probe = binaryen.readBinary(new Uint8Array(input));
	const top = binaryen.Const.getValueI32(
		binaryen.getGlobalInfo(probe.getGlobalByIndex(0)).init
	) as number;
	probe.dispose();
	return top;
}

/**
 * Translates the tuned interpreter with folio's call-shaped pass.
 *
 * The tuned module declares one page, which binaryen writes as a one-byte LEB, so the 1,024-page
 * initial the pre-tuned binary had does not exist to patch; the host supplies the memory and the
 * declared minimum stays as it is.
 */
export async function buildElasticCall(root: string, folio: string): Promise<ElasticBuild> {
	const input = new Uint8Array(readFileSync(join(root, ELASTIC_SOURCE)));
	const { translate } = (await import(join(folio, 'scripts/research/elastic-translate.ts'))) as {
		translate(
			bytes: Uint8Array,
			options: Record<string, unknown>
		): { bytes: ArrayLike<number>; stats: unknown };
	};
	const { patchGlue } = (await import(join(folio, 'scripts/research/elastic-pager-glue.ts'))) as {
		patchGlue(source: string): string;
	};
	const top = await stackTop(folio, input);
	const stackEnd = top - 8 * MIB;
	const tableBase = Math.ceil(stackEnd / PAGE) * PAGE;
	const tablesPage = (tableBase + PAGE * 4) / PAGE;
	const began = performance.now();
	const result = translate(input, {
		exempt: true,
		tableBase,
		staticLimit: stackEnd,
		stackFloor: top - MIB,
		shape: 'call'
	});
	const buildMs = Math.round(performance.now() - began);
	const wasm = Uint8Array.from(result.bytes);
	if (!WebAssembly.validate(wasm as BufferSource))
		throw new Error('the translated module is not valid');
	const windowPage = Math.floor((top - MIB) / PAGE);
	const heapStart = Math.ceil(top / PAGE);
	const layout: ElasticLayout = {
		arm: 'call',
		tableBase,
		identity: [
			[0, tablesPage],
			[windowPage, heapStart]
		],
		heapStart,
		frameRuns: [
			[tablesPage, windowPage],
			[heapStart, null]
		],
		declaredPages: 1,
		sourceSha256: sha256(input),
		moduleSha256: sha256(wasm),
		sourceBytes: input.length,
		moduleBytes: wasm.length,
		stats: result.stats,
		buildMs
	};
	const glue = patchGlue(readFileSync(join(root, ELASTIC_GLUE_SOURCE), 'utf8'))
		.replaceAll('globalThis.__folioHeapHook', 'Module.__folioHeapHook')
		.replaceAll('globalThis.__folioHeap', 'Module.__folioHeap')
		.replaceAll('self.location.href', '"https://invalid.local/php"');
	return { wasm, layout, glue };
}

const locked = (path: string, bytes: Uint8Array | string): LockedFile => ({
	path,
	bytes: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length,
	sha256: sha256(bytes)
});

/** the lock a build earns: what it read, what it wrote and the pass in between */
export function lockFor(
	root: string,
	folio: string,
	commit: string,
	built: ElasticBuild
): ElasticLockFile {
	return {
		name: 'drupflare-elastic-pin',
		version: 1,
		arm: 'call',
		source: locked(ELASTIC_SOURCE, readFileSync(join(root, ELASTIC_SOURCE))),
		glueSource: locked(ELASTIC_GLUE_SOURCE, readFileSync(join(root, ELASTIC_GLUE_SOURCE))),
		pass: { repo: 'gmitch215/folio', commit, sha256: passDigest(folio) },
		module: locked(ELASTIC_OUT.wasm, built.wasm),
		glue: locked(ELASTIC_OUT.glue, built.glue),
		exports: exportNames(built.wasm).size
	};
}

/** the first way a build differs from the lock, or undefined when it reproduces it */
export function lockMismatch(lock: ElasticLockFile, held: ElasticLockFile): string | undefined {
	const pairs: [string, unknown, unknown][] = [
		['source', lock.source.sha256, held.source.sha256],
		['glue source', lock.glueSource.sha256, held.glueSource.sha256],
		['pass', lock.pass.sha256, held.pass.sha256],
		['module', lock.module.sha256, held.module.sha256],
		['glue', lock.glue.sha256, held.glue.sha256],
		['exports', lock.exports, held.exports]
	];
	const bad = pairs.find(([, a, b]) => a !== b);
	return bad ? `${bad[0]} is ${String(bad[1])}, the lock names ${String(bad[2])}` : undefined;
}

/** how one emit ended */
export type ElasticEmit =
	| { state: 'built'; module: string; bytes: number; exports: number }
	| { state: 'skipped'; reason: string };

/**
 * Builds `.interp/php8.5.elastic-call.wasm` and its layout and glue.
 *
 * Absent folio checkout: nothing is written and the emit answers `skipped`, because the pass is not
 * published and a clean clone has no way to run it. Only the paged integration specs import the
 * output, so the default bundle does not need it. A pass that runs and produces a module that drops an
 * export or differs from the lock throws, which the strict restore turns into an exit 1. `pin`
 * rewrites the lock instead of comparing against it.
 */
export async function emitElasticCall(
	root: string,
	options: { pin?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<ElasticEmit> {
	const folio = folioCheckout(root, options.env);
	const out = (name: keyof typeof ELASTIC_OUT) => join(root, ELASTIC_OUT[name]);
	if (!folio) {
		return {
			state: 'skipped',
			reason: 'skipped: no folio checkout (FOLIO_SRC or ../../js/folio), so the paged integration specs cannot run'
		};
	}
	const built = await buildElasticCall(root, folio);
	const compared = compareExports(
		new Uint8Array(readFileSync(join(root, ELASTIC_SOURCE))),
		built.wasm
	);
	if (compared.missing.length > 0 || compared.required.length > 0) {
		throw new Error(
			`the pass dropped ${compared.missing.length} export(s) (${compared.missing.slice(0, 3)}) ` +
				`and ${compared.required.length} required one(s) (${compared.required})`
		);
	}
	const lockFile = join(root, ELASTIC_LOCK);
	const commit = options.pin
		? passCommit(folio)
		: existsSync(lockFile)
			? (JSON.parse(readFileSync(lockFile, 'utf8')) as ElasticLockFile).pass.commit
			: 'unknown';
	const earned = lockFor(root, folio, commit, built);
	if (options.pin) {
		writeFileSync(lockFile, JSON.stringify(earned, null, '\t') + '\n');
	} else if (existsSync(lockFile)) {
		const mismatch = lockMismatch(earned, JSON.parse(readFileSync(lockFile, 'utf8')));
		if (mismatch) throw new Error(`the build does not reproduce ${ELASTIC_LOCK}: ${mismatch}`);
	}
	mkdirSync(join(root, '.interp'), { recursive: true });
	writeFileSync(out('wasm'), built.wasm);
	writeFileSync(out('layout'), JSON.stringify(built.layout, null, '\t'));
	writeFileSync(out('glue'), built.glue);
	return {
		state: 'built',
		module: ELASTIC_OUT.wasm,
		bytes: built.wasm.length,
		exports: compared.output
	};
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, '..', '..');
	const result = await emitElasticCall(root, { pin: process.argv.includes('--pin') });
	console.log(
		result.state === 'built'
			? `elastic-call: ${result.module} (${result.bytes} bytes, ${result.exports} exports)`
			: `elastic-call: skipped, ${result.reason}`
	);
}
