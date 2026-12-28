import { MemoryPool } from '@gmitch215/folio/memory';
import lock from '../../interp.lock.json';
import type { SiteEnv } from '../env';
import { isArena, releaseArena } from './arena';

/** globals the deleted runtime shim installed; nothing sets them now, so both read as absent */
export const shimGlobals = globalThis as unknown as {
	Asyncify?: { __cfwStub?: boolean };
	__cfwAsyncifyCalls?: number;
};

/**
 * Interpreters alive in this isolate, by object id.
 *
 * Module scope is per isolate and an isolate can host several objects, so two interpreters can
 * share one 128 MiB allocation. Weak references; uncollected memory still counts toward the limit.
 */
const residentInterpreters = new Map<string, WeakRef<object>>();

/**
 * The linear memory of the last interpreter this isolate dropped, until V8 collects it.
 *
 * A dropped interpreter's memory comes back only when V8 collects it, and a boot beside it holds
 * both heaps (3 of 4 boots found it alive on deployed farmOS). The binary imports its memory, so a
 * boot zeroes this one and instantiates into it. Weak, one slot.
 */
const spareMemory = new MemoryPool();
const SPARE_KEY = 'interpreter';

const fixedMemories = new WeakSet<WebAssembly.Memory>();

/** marks a memory whose maximum equals its start size, which a boot cannot grow to its own size */
export function markFixedMemory(memory: WebAssembly.Memory): void {
	fixedMemories.add(memory);
}

const pagedInterpreters = new WeakSet<object>();

/** marks an interpreter booted on a paged seam, which is never retained past its session */
export function markPagedInterpreter(interpreter: object): void {
	pagedInterpreters.add(interpreter);
}

/** whether an interpreter was booted on a paged seam */
export function isPagedInterpreter(interpreter: object | undefined): boolean {
	return interpreter !== undefined && pagedInterpreters.has(interpreter);
}

/** remembers a dropped interpreter's memory for the next boot; nothing may run in it afterwards */
export function keepSpareMemory(php: object | undefined): void {
	const memory = (php as { binary?: { wasmMemory?: unknown } } | undefined)?.binary?.wasmMemory;
	if (!(memory instanceof WebAssembly.Memory)) return;
	// a paged interpreter dropped by a failed slice reaches here before its session clears it, and
	// a flat boot claiming it would grow past its fixed maximum
	if (fixedMemories.has(memory)) return;
	// the arena is handed to its next owner, never to the spare pool, which has no owner to check
	if (isArena(memory)) {
		releaseArena(memory);
		return;
	}
	spareMemory.keep(SPARE_KEY, memory);
}

/**
 * The dropped memory if V8 has not collected it yet, zeroed, since the module assumes zeros.
 *
 * With `pages` the boot needs exactly that size: a smaller spare grows to it, and a larger one stays
 * kept (a memory cannot shrink), so that boot allocates its own.
 */
export function takeSpareMemory(pages?: number): WebAssembly.Memory | undefined {
	const kept = spareMemory.bytes(SPARE_KEY);
	// a claim with nothing kept allocates a full interpreter memory, which the boot would then discard
	if (kept === 0) return undefined;
	if (pages === undefined) {
		const claim = spareMemory.claim(SPARE_KEY, INTERPRETER_MEMORY);
		return claim.reused ? claim.memory : undefined;
	}
	if (kept > pages * 65_536) return undefined;
	const claim = spareMemory.claim(
		SPARE_KEY,
		{ ...INTERPRETER_MEMORY, initial: pages },
		{ acceptLarger: false }
	);
	return claim.reused ? claim.memory : undefined;
}

/**
 * The pages a shipping interpreter's memory starts with: the tuned binary's import limits
 * (`INITIAL_PAGES` in `initial/pages.ts`). A disagreement fails every boot with a LinkError.
 */
export const INTERPRETER_MEMORY = { initial: 1024, maximum: 65536 } as const;

/**
 * The pinned interpreter and the pages it is tuned to start with.
 *
 * A heap image holds the static data, the stack and every heap pointer of the binary that took it,
 * so it is valid for that binary only; a pin bump that moves any of them must refuse old images.
 */
export const INTERPRETER_IDENTITY = `${(
	lock.files.find((f) => f.path.endsWith('.wasm'))?.sha256 ?? 'unpinned'
).slice(0, 16)}:${INTERPRETER_MEMORY.initial}`;

/** @internal the bytes a dropped, still uncollected memory holds, for a spec and `/serve-stats` */
export function spareMemoryBytes(): number {
	return spareMemory.bytes(SPARE_KEY);
}

let isolateIdMemo: string | undefined;
let isolateStartedMemo = 0;

/** this isolate's id, minted on first use because workerd refuses randomness at global scope */
export function isolateId(): string {
	if (isolateIdMemo === undefined) {
		isolateIdMemo = crypto.randomUUID();
		isolateStartedMemo = Date.now();
	}
	return isolateIdMemo;
}

/** when this isolate first needed its id, which is the first request or alarm it served */
export function isolateStartedAt(): number {
	isolateId();
	return isolateStartedMemo;
}

const instanceIds = new WeakMap<object, string>();
const interpreterIds = new WeakMap<object, string>();

function idOf(ids: WeakMap<object, string>, owner: object): string {
	let id = ids.get(owner);
	if (id === undefined) {
		id = crypto.randomUUID();
		ids.set(owner, id);
	}
	return id;
}

/**
 * Which incarnation answers: the isolate (changes when the platform replaces it, by an abort or a
 * memory reset), the object instance (changes when the object restarts, even in the same isolate)
 * and the interpreter (changes at every interpreter creation). The instance and interpreter ids
 * are minted on first read and stay fixed for the life of the thing they name.
 */
export function incarnation(
	instance: object,
	php: object | undefined,
	phpBootedAt: number | undefined
): {
	isolate: { id: string; startedAt: number };
	instance: string;
	interpreter: { id: string; bootedAt: number | null } | null;
} {
	return {
		isolate: { id: isolateId(), startedAt: isolateStartedAt() },
		instance: idOf(instanceIds, instance),
		interpreter: php ? { id: idOf(interpreterIds, php), bootedAt: phpBootedAt ?? null } : null
	};
}

/** records whether an object holds an interpreter at the end of an invocation */
export function noteResident(objectId: string, php: object | undefined): void {
	if (php) residentInterpreters.set(objectId, new WeakRef(php));
	else residentInterpreters.delete(objectId);
}

function linearBytesOf(php: object): number {
	const b = (php as { binary?: { HEAPU8?: unknown; wasmMemory?: { buffer?: ArrayBufferLike } } })
		.binary;
	if (b?.HEAPU8 instanceof Uint8Array) return b.HEAPU8.byteLength;
	return b?.wasmMemory?.buffer?.byteLength ?? 0;
}

/** every interpreter this isolate still holds, and their linear memory added together */
export function isolateResidency(): { id: string; interpreters: number; linearBytes: number } {
	let interpreters = 0;
	let linearBytes = 0;
	for (const [objectId, ref] of residentInterpreters) {
		const php = ref.deref();
		if (!php) {
			residentInterpreters.delete(objectId);
			continue;
		}
		interpreters++;
		linearBytes += linearBytesOf(php);
	}
	return { id: isolateId(), interpreters, linearBytes };
}

/**
 * Whether an evicted instance's interpreter is kept for the next one (on unless
 * `RETAIN_INTERPRETER=0`).
 *
 * An adopted interpreter answered the first request after an idle gap in 61-169 ms against
 * 1,033-2,463 ms booting (deployed, 2026-09-24); when the isolate is gone the boot is ordinary.
 */
export function retainInterpreterEnabled(env?: SiteEnv): boolean {
	return (
		String((env as { RETAIN_INTERPRETER?: string } | undefined)?.RETAIN_INTERPRETER ?? '1') !==
		'0'
	);
}

/**
 * Linear memory above which the interpreter is dropped at the end of an invocation.
 *
 * `USE_ZEND_ALLOC=0` means PHP never returns memory between requests, so demand in one incarnation
 * is cumulative (108.50 MiB after provisioning, 122.63 then 138.63 after two authenticated renders,
 * past the 128 MiB limit).
 *
 * 112 MiB sits above the render plateau of 108.50 and below the first over-large rung, so a serving
 * object never recycles and a freshly installed one always does. A platform figure, not a plan
 * budget (128 MiB on free and paid).
 */
export function recycleAboveBytes(env?: SiteEnv): number {
	const n = Number(env?.RECYCLE_ABOVE_BYTES);
	if (Number.isFinite(n) && n > 0) return Math.max(32 * 1024 * 1024, Math.floor(n));
	return 117_440_512;
}

/**
 * The whole isolate's ceiling, the one the platform enforces.
 *
 * `RECYCLE_ABOVE_BYTES` compares wasm linear memory only, so it fires too late (the 128 MiB covers
 * the JS heap too). 124 MiB holds 4 MiB back for one workload landing above a growth rung.
 * Separate from it because an operator who set that set a linear number, and reading it as a total
 * would recycle on every request.
 */
export function isolateAboveBytes(env?: SiteEnv): number {
	const n = Number(env?.ISOLATE_ABOVE_BYTES);
	if (Number.isFinite(n) && n > 0) return Math.max(64 * 1024 * 1024, Math.floor(n));
	return 130_023_424;
}
