import binaryenPackage from 'binaryen';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pin } from './unified-pass.ts';
import { binaryen, loadBinaryen } from './unified-walk.ts';

const MIB = 1_048_576;
const PAGE = 65_536;

/** the tuned interpreter the pass translates, and the tuned glue it is patched from */
export const UNIFIED_SOURCE = '.interp/php8.5.tuned.wasm';
export const UNIFIED_GLUE_SOURCE = '.interp/php8.5-worker.tuned.mjs';

/** the functions the clone shape covers, by name; the 0.99 cover of the Drupal dynamic count */
export const UNIFIED_CLONES = 'config/unified-clone.json';

/** the pin: the bytes the build must reproduce, and the pass files that produced them */
export const UNIFIED_LOCK = 'config/unified.lock.json';

export const UNIFIED_OUT = {
	wasm: '.interp/php8.5.unified.wasm',
	layout: '.interp/php8.5.unified.json',
	glue: '.interp/php8.5-worker.unified.mjs'
} as const;

/** the modules the pass is made of, relative to this directory; their digest names the pass */
const PASS_FILES = ['unified-pass.ts', 'unified-walk.ts'] as const;

/** the globals the glue writes at start; the pager and the mode test read them by export name */
const MODE_EXPORTS = ['cfw_mode', 'cfw_pin', 'cfw_stack_floor'] as const;

export interface UnifiedLayout {
	arm: 'call';
	tableBase: number;
	identity: [number, number][];
	heapStart: number;
	frameRuns: [number, number | null][];
	declaredPages: number;
	stackTop: number;
	pagedPin: number;
	pagedFloor: number;
	cloneCount: number;
	sourceSha256: string;
	moduleSha256: string;
	sourceBytes: number;
	moduleBytes: number;
}

export interface LockedFile {
	path: string;
	bytes: number;
	sha256: string;
}

export interface UnifiedLock {
	name: 'drupflare-unified-pin';
	version: 1;
	shape: 'call';
	cloneShape: 'inline';
	clones: LockedFile & { count: number };
	source: LockedFile;
	glueSource: LockedFile;
	pass: { files: { name: string; sha256: string }[]; sha256: string };
	module: LockedFile;
	glue: LockedFile;
	layout: LockedFile;
	exports: number;
}

export interface UnifiedBuild {
	wasm: Uint8Array;
	glue: string;
	layout: UnifiedLayout;
}

const sha256 = (bytes: Uint8Array | string): string =>
	createHash('sha256').update(bytes).digest('hex');

const locked = (path: string, bytes: Uint8Array | string): LockedFile => ({
	path,
	bytes: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length,
	sha256: sha256(bytes)
});

/** the names a module exports */
export function exportNames(bytes: Uint8Array): Set<string> {
	// workers-types types Module as abstract inside this program, as it does in the other scripts
	const Compiled = WebAssembly.Module as unknown as new (b: BufferSource) => WebAssembly.Module;
	return new Set(
		WebAssembly.Module.exports(new Compiled(bytes as BufferSource)).map((e) => e.name)
	);
}

// the emscripten glue builds its eight heap views in one place and reads strings with two helpers;
// the first anchor swaps the views and the other two keep a string scan off a per-byte proxy
const VIEWS = 'var cfwSafeSubarray=function(v){';
const TO_STRING =
	'var UTF8ToString=(ptr,maxBytesToRead)=>{ptr>>>=0;return ptr?UTF8ArrayToString(HEAPU8,ptr,maxBytesToRead):""};';
const FROM_STRING =
	'var stringToUTF8=(str,outPtr,maxBytesToWrite)=>stringToUTF8Array(str,HEAPU8,outPtr,maxBytesToWrite);';
const VIEW_HOOK =
	'var __h=globalThis.__folioHeapHook&&globalThis.__folioHeapHook(v);if(__h)return __h;';
const INSTANTIATE =
	'if(Module["instantiateWasm"]){try{return Module["instantiateWasm"](info,receiveInstance)}';
const CTORS = 'addOnInit(wasmExports["__wasm_call_ctors"]);';

/** the tuned glue with folio's logical heap hooks, and the mode globals set when a heap is bound */
export function patchGlue(source: string, pagedPin: number, pagedFloor: number): string {
	for (const anchor of [VIEWS, TO_STRING, FROM_STRING, INSTANTIATE, CTORS])
		if (source.split(anchor).length !== 2)
			throw new Error(`unified glue anchor not found once: ${anchor.slice(0, 40)}`);
	const hooked = source
		.replace(VIEWS, () => VIEWS + VIEW_HOOK)
		.replace(
			TO_STRING,
			() =>
				'var UTF8ToString=(ptr,maxBytesToRead)=>{ptr>>>=0;if(!ptr)return"";var h=globalThis.__folioHeap;' +
				'if(h){var b=h.cstr(ptr,maxBytesToRead);return UTF8ArrayToString(b,0,b.length)}' +
				'return UTF8ArrayToString(HEAPU8,ptr,maxBytesToRead)};'
		)
		.replace(
			FROM_STRING,
			() =>
				'var stringToUTF8=(str,outPtr,maxBytesToWrite)=>{var h=globalThis.__folioHeap;' +
				'if(!h)return stringToUTF8Array(str,HEAPU8,outPtr,maxBytesToWrite);' +
				'outPtr>>>=0;if(!(maxBytesToWrite>0))return 0;' +
				'var t=new Uint8Array(Math.min(maxBytesToWrite,4*str.length+1));' +
				'var n=stringToUTF8Array(str,t,0,t.length);h.write(outPtr,t.subarray(0,n+1));return n};'
		)
		.replaceAll('globalThis.__folioHeapHook', 'Module.__folioHeapHook')
		.replaceAll('globalThis.__folioHeap', 'Module.__folioHeap')
		.replaceAll('self.location.href', '"https://invalid.local/php"');
	// unpaged: the folio imports exist and are never called, because the mode globals stay at their defaults
	const withStubs = hooked.replace(
		INSTANTIATE,
		() =>
			'info["folio"]??={slow(){throw new Error("folio.slow called in unpaged mode")},' +
			'stack_miss(){throw new Error("folio.stack_miss called in unpaged mode")}};' +
			INSTANTIATE
	);
	return withStubs.replace(
		CTORS,
		() =>
			'if(Module["__folioHeap"]){wasmExports["cfw_mode"].value=1;' +
			`wasmExports["cfw_pin"].value=${pagedPin};` +
			`wasmExports["cfw_stack_floor"].value=${pagedFloor}}` +
			CTORS
	);
}

/** translates the tuned interpreter into the unified module, its glue and its layout */
export function buildUnified(
	source: Uint8Array,
	glueSource: string,
	names: string[]
): UnifiedBuild {
	loadBinaryen(binaryenPackage);
	const probe = binaryen.readBinary(new Uint8Array(source));
	const top = binaryen.Const.getValueI32(
		binaryen.getGlobalInfo(probe.getGlobalByIndex(0)).init
	) as number;
	probe.dispose();
	const stackEnd = top - 8 * MIB;
	const tableBase = Math.ceil(stackEnd / PAGE) * PAGE;
	const floor = top - MIB;
	// u1 values: the pin sits three pages past the table base, the floor one mib under the stack top
	const pagedPin = tableBase + 3 * PAGE;
	const pagedFloor = floor;
	const result = pin(source, {
		shape: 'call',
		tableBase,
		staticLimit: stackEnd,
		clone: new Set(names),
		cloneShape: 'inline'
	});
	if (result.stats.clones !== names.length)
		throw new Error(
			`the pass cloned ${result.stats.clones} of ${names.length} named functions`
		);
	const wasm = result.bytes;
	if (!WebAssembly.validate(wasm as BufferSource))
		throw new Error('the unified module is not valid');
	const tablesPage = (tableBase + PAGE * 4) / PAGE;
	const layout: UnifiedLayout = {
		arm: 'call',
		tableBase,
		identity: [
			[0, tablesPage],
			[Math.floor(floor / PAGE), Math.ceil(top / PAGE)]
		],
		heapStart: Math.ceil(top / PAGE),
		frameRuns: [
			[tablesPage, Math.floor(floor / PAGE)],
			[Math.ceil(top / PAGE), null]
		],
		declaredPages: 1,
		stackTop: top,
		pagedPin,
		pagedFloor,
		cloneCount: names.length,
		sourceSha256: sha256(source),
		moduleSha256: sha256(wasm),
		sourceBytes: source.length,
		moduleBytes: wasm.length
	};
	return { wasm, glue: patchGlue(glueSource, pagedPin, pagedFloor), layout };
}

/** the pass files' names and digests, in a fixed order */
function passFiles(): { name: string; sha256: string }[] {
	const dir = import.meta.dirname;
	return PASS_FILES.map((name) => ({ name, sha256: sha256(readFileSync(join(dir, name))) }));
}

/** the lock a build earns: what it read, what it wrote and the pass in between */
export function lockFor(root: string, names: string[], built: UnifiedBuild): UnifiedLock {
	const cloneBytes = readFileSync(join(root, UNIFIED_CLONES));
	const files = passFiles();
	const layoutText = JSON.stringify(built.layout, null, '\t') + '\n';
	return {
		name: 'drupflare-unified-pin',
		version: 1,
		shape: 'call',
		cloneShape: 'inline',
		clones: { ...locked(UNIFIED_CLONES, cloneBytes), count: names.length },
		source: locked(UNIFIED_SOURCE, readFileSync(join(root, UNIFIED_SOURCE))),
		glueSource: locked(
			UNIFIED_GLUE_SOURCE,
			readFileSync(join(root, UNIFIED_GLUE_SOURCE), 'utf8')
		),
		pass: { files, sha256: sha256(files.map((f) => f.name + f.sha256).join('\n')) },
		module: locked(UNIFIED_OUT.wasm, built.wasm),
		glue: locked(UNIFIED_OUT.glue, built.glue),
		layout: locked(UNIFIED_OUT.layout, layoutText),
		exports: exportNames(built.wasm).size
	};
}

/** the first way a build differs from the lock, or undefined when it reproduces it */
export function lockMismatch(earned: UnifiedLock, held: UnifiedLock): string | undefined {
	const pairs: [string, unknown, unknown][] = [
		['clones', earned.clones.sha256, held.clones.sha256],
		['source', earned.source.sha256, held.source.sha256],
		['glue source', earned.glueSource.sha256, held.glueSource.sha256],
		['pass', earned.pass.sha256, held.pass.sha256],
		['module', earned.module.sha256, held.module.sha256],
		['glue', earned.glue.sha256, held.glue.sha256],
		['layout', earned.layout.sha256, held.layout.sha256],
		['exports', earned.exports, held.exports]
	];
	const bad = pairs.find(([, a, b]) => a !== b);
	return bad ? `${bad[0]} is ${String(bad[1])}, the lock names ${String(bad[2])}` : undefined;
}

/** builds the unified files from the tuned interpreter; repin rewrites the lock instead of checking it */
export function emitUnified(
	root: string,
	repin = false
): { bytes: number; sourceBytes: number; exports: number; clones: number; lock: string } {
	const names = JSON.parse(readFileSync(join(root, UNIFIED_CLONES), 'utf8')) as string[];
	const source = new Uint8Array(readFileSync(join(root, UNIFIED_SOURCE)));
	const glueSource = readFileSync(join(root, UNIFIED_GLUE_SOURCE), 'utf8');
	const built = buildUnified(source, glueSource, names);
	const sourceExports = exportNames(source);
	const outExports = exportNames(built.wasm);
	const missing = [...sourceExports].filter((n) => !outExports.has(n));
	const absent = MODE_EXPORTS.filter((n) => !outExports.has(n));
	if (missing.length > 0 || absent.length > 0)
		throw new Error(
			`the unified module drops exports (${missing}) or lacks mode globals (${absent})`
		);
	const lockFile = join(root, UNIFIED_LOCK);
	const earned = lockFor(root, names, built);
	if (repin) {
		writeFileSync(lockFile, JSON.stringify(earned, null, '\t') + '\n');
	} else if (!existsSync(lockFile)) {
		throw new Error(`${UNIFIED_LOCK} is missing; run with --pin to write it`);
	} else {
		const mismatch = lockMismatch(earned, JSON.parse(readFileSync(lockFile, 'utf8')));
		if (mismatch) throw new Error(`the build does not reproduce ${UNIFIED_LOCK}: ${mismatch}`);
	}
	mkdirSync(join(root, '.interp'), { recursive: true });
	writeFileSync(join(root, UNIFIED_OUT.wasm), built.wasm);
	writeFileSync(join(root, UNIFIED_OUT.layout), JSON.stringify(built.layout, null, '\t') + '\n');
	writeFileSync(join(root, UNIFIED_OUT.glue), built.glue);
	return {
		bytes: built.wasm.length,
		sourceBytes: source.length,
		exports: outExports.size,
		clones: names.length,
		lock: repin ? 'written' : 'matched'
	};
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, '..', '..');
	const r = emitUnified(root, process.argv.slice(2).includes('--pin'));
	console.log(
		`unified: ${UNIFIED_OUT.wasm} ${r.bytes} bytes (source ${r.sourceBytes}), ` +
			`${r.exports} exports, ${r.clones} clones, lock ${r.lock}`
	);
}
