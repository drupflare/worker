import type { SiteEnv } from '../env';
import { isNavigation, warmingResponse } from '../ops/warm/page';

const MIB = 1_048_576;
const PAGE_BYTES = 65_536;

/** the declared size the tuned module imports; an arena below it would not hold the import */
export const ARENA_MIB_MIN = 64;

/** the largest arena; 104 leaves six MiB under the 110 MiB reset line */
export const ARENA_MIB_MAX = 104;

/** the import's declared pages (`INTERPRETER_MEMORY` in `isolate.ts`, which a spec pins to these) */
export const ARENA_DECLARED_PAGES = 1024;
const DECLARED_MAXIMUM_PAGES = 65_536;

/** the watermark sits this far under the arena unless `ARENA_WATERMARK_MIB` says otherwise */
const DEFAULT_WATERMARK_GAP_MIB = 10;

/** logical peaks are kept for this many paths, as the demand table is */
const PEAK_PATHS_MAX = 40;

interface Hooks {
	route: () => string | undefined;
	onCross: (mib: number, route: string | undefined) => void;
	watermark: number;
}

/** what an acquire returns: the arena, or a refusal because another object holds it */
export type ArenaGrant = { memory: WebAssembly.Memory } | { denied: true };

let arena: WebAssembly.Memory | undefined;
let arenaBytes = 0;
/** the object id holding the arena, while its interpreter lives; kept here, shown only as a hash */
let heldBy: string | undefined;
let created = 0;
let denied = 0;
let hooks: Hooks | undefined;
let crossing: { atMiB: number; route: string | undefined } | undefined;
let holderDrop: (() => void) | undefined;
const logicalPeaks = new WeakMap<object, Record<string, number>>();
const grantedBytes = new WeakMap<object, number>();

function mibOf(
	env: SiteEnv | undefined,
	key: keyof SiteEnv,
	min: number,
	max: number
): number | undefined {
	const raw = env?.[key];
	if (raw === undefined || raw === '') return undefined;
	const mib = Number(raw);
	if (!Number.isInteger(mib) || mib < min || mib > max)
		throw new RangeError(`${String(key)} must be an integer from ${min} to ${max}, got ${raw}`);
	return mib;
}

/** the arena size `ARENA_MIB` asks for, or undefined when unset; a value out of range throws */
export function arenaBytesOf(env?: SiteEnv): number | undefined {
	const mib = mibOf(env, 'ARENA_MIB', ARENA_MIB_MIN, ARENA_MIB_MAX);
	return mib === undefined ? undefined : mib * MIB;
}

/** the size the memory is declared at and grows from: `ARENA_INITIAL_MIB`, 64 by default */
export function initialBytesOf(env: SiteEnv | undefined, arenaSize: number): number {
	const mib = mibOf(env, 'ARENA_INITIAL_MIB', ARENA_MIB_MIN, arenaSize / MIB);
	return (mib ?? ARENA_MIB_MIN) * MIB;
}

/** the growth size that arms the watermark: `ARENA_WATERMARK_MIB`, the arena less ten by default */
export function watermarkBytesOf(env: SiteEnv | undefined, arenaSize: number): number {
	const mib = mibOf(env, 'ARENA_WATERMARK_MIB', 1, arenaSize / MIB);
	return mib === undefined ? arenaSize - DEFAULT_WATERMARK_GAP_MIB * MIB : mib * MIB;
}

/** the size of the isolate's arena once one exists, so a later caller cannot pick another */
export function currentArenaBytes(): number | undefined {
	return arena ? arenaBytes : undefined;
}

/**
 * Creates an interpreter memory. A second one while an arena is held is refused, unless the caller
 * is an object denied the arena, which boots plain beside it (`beside`).
 */
export function newMemory(
	descriptor: { initial: number; maximum: number },
	beside = false
): WebAssembly.Memory {
	if (arena && !beside) throw new Error('a second interpreter memory beside the arena');
	const memory = new WebAssembly.Memory(descriptor);
	created += 1;
	return memory;
}

/** the watermark's growth hook; installed under the governor so a refused grow never reaches it */
function watchGrowth(memory: WebAssembly.Memory): void {
	const inner = memory.grow;
	Object.defineProperty(memory, 'grow', {
		configurable: true,
		writable: true,
		value(pages: number): number {
			const before = memory.buffer.byteLength;
			const result = inner.call(memory, pages);
			const after = memory.buffer.byteLength;
			const h = hooks;
			if (h && !crossing && before < h.watermark && after >= h.watermark) {
				const route = h.route();
				crossing = { atMiB: after / MIB, route };
				h.onCross(after / MIB, route);
			}
			return result;
		}
	});
}

export interface ArenaOptions {
	/** the declared size; the memory grows from here on demand */
	initialBytes: number;
	/** the growth size that records the crossing; once per isolate */
	watermarkBytes: number;
	/** the route class of the request in flight, read at the crossing */
	route: () => string | undefined;
	/** called once, at the first grow past the watermark */
	onCross: (mib: number, route: string | undefined) => void;
	/** drops the owner's interpreter when it is idle, so a denied object can take the arena from it */
	drop?: () => void;
}

/** how long a denied boot waits for the arena; a cold background render holds it 3 to 8 s */
export const ARENA_WAIT_MS = 10_000;
const ARENA_POLL_MS = 20;

/**
 * Asks for the isolate's arena on behalf of an object. The arena has one owner at a time: it is
 * granted to a new owner, or to its current owner again, and zeroed on each grant. While another
 * object holds it the answer is `denied`, and nothing is zeroed. The owner releases it with
 * {@link releaseArena} when it drops its interpreter.
 */
export function acquireArena(bytes: number, owner: string, options: ArenaOptions): ArenaGrant {
	const grant = tryAcquire(bytes, owner, options);
	if ('denied' in grant) denied += 1;
	return grant;
}

/**
 * {@link acquireArena} retried every poll until `maxMs` passes. One refusal is counted, however
 * many polls it took.
 */
export async function acquireArenaWithin(
	bytes: number,
	owner: string,
	options: ArenaOptions,
	maxMs: number
): Promise<ArenaGrant> {
	const until = Date.now() + maxMs;
	let grant = tryAcquire(bytes, owner, options);
	while ('denied' in grant && Date.now() < until) {
		await new Promise((resolve) => setTimeout(resolve, ARENA_POLL_MS));
		grant = tryAcquire(bytes, owner, options);
	}
	if ('denied' in grant) denied += 1;
	return grant;
}

/** one attempt; an idle holder gives the arena up here through its drop, a busy one keeps it */
function tryAcquire(bytes: number, owner: string, options: ArenaOptions): ArenaGrant {
	if (heldBy !== undefined && heldBy !== owner) holderDrop?.();
	if (heldBy !== undefined && heldBy !== owner) return { denied: true };
	if (arena && arenaBytes !== bytes) return { denied: true };
	hooks = { route: options.route, onCross: options.onCross, watermark: options.watermarkBytes };
	if (!arena) {
		const memory = newMemory({
			initial: options.initialBytes / PAGE_BYTES,
			maximum: bytes / PAGE_BYTES
		});
		arena = memory;
		arenaBytes = bytes;
		watchGrowth(memory);
	} else {
		new Uint8Array(arena.buffer).fill(0);
	}
	heldBy = owner;
	holderDrop = options.drop;
	return { memory: arena };
}

/** a boot refused the arena because another object holds it; the object answers it, it does not reset */
export class ArenaBusy extends Error {
	constructor() {
		super('the interpreter arena is held by another object');
		this.name = 'ArenaBusy';
	}
}

/** the answer a request gets when its boot is refused the arena: the loading page for a navigation */
export function arenaBusyResponse(request?: Request): Response {
	if (isNavigation(request))
		return warmingResponse({
			stage: 'warming',
			retryAfterSeconds: 2,
			request,
			headers: { 'x-cfw-busy': 'arena' }
		});
	return Response.json(
		{ ok: false, error: 'busy', how: 'the interpreter arena is held by another object; retry' },
		{ status: 503, headers: { 'retry-after': '2', 'x-cfw-busy': 'arena' } }
	);
}

/**
 * Releases the arena when `memory` is it, because its owner dropped the interpreter on it. A memory
 * that is not the arena does nothing.
 */
export function releaseArena(memory: WebAssembly.Memory): void {
	if (memory !== arena) return;
	heldBy = undefined;
	holderDrop = undefined;
}

/** whether `memory` is the isolate's arena */
export function isArena(memory: WebAssembly.Memory): boolean {
	return memory === arena;
}

/** a short, non-reversible tag for an owner id, the only form `/serve-stats` shows */
export function ownerHash(owner: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < owner.length; i++) {
		h ^= owner.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, '0');
}

/** the tag of the object holding the arena now, or null when it is free or unused */
export function arenaOwnerHash(): string | null {
	return heldBy === undefined ? null : ownerHash(heldBy);
}

/** how many boots were refused the arena because another object held it, for `/serve-stats` */
export function arenaDeniedCount(): number {
	return denied;
}

/** records the arena size an object boots with (undefined for a plain boot), for its cap */
export function noteGrant(site: object, bytes: number | undefined): void {
	if (bytes === undefined) grantedBytes.delete(site);
	else grantedBytes.set(site, bytes);
}

/** the arena size this object boots with, or undefined when it has no arena */
export function grantedArenaOf(site: object): number | undefined {
	return grantedBytes.get(site);
}

/** the first grow past the watermark this isolate made, for `/serve-stats` */
export function arenaCrossing(): { atMiB: number; route: string | undefined } | undefined {
	return crossing;
}

/** how many interpreter memories this isolate has created, for `/serve-stats` */
export function memoryCreates(): number {
	return created;
}

/** the configured arena in MiB for `/serve-stats`; null when unset or the setting is invalid */
export function arenaMibOf(env?: SiteEnv): number | null {
	try {
		const bytes = arenaBytesOf(env) ?? currentArenaBytes();
		return bytes === undefined ? null : bytes / MIB;
	} catch {
		return null;
	}
}

/** the watermark in MiB for `/serve-stats`; null when no arena is set or the settings are invalid */
export function arenaWatermarkMibOf(env?: SiteEnv): number | null {
	try {
		const bytes = arenaBytesOf(env) ?? currentArenaBytes();
		return bytes === undefined ? null : watermarkBytesOf(env, bytes) / MIB;
	} catch {
		return null;
	}
}

/** the guest's heap end (`brk`, layout field 1) in bytes, or undefined when the build has no layout */
export function guestBrkOf(binary: object | undefined): number | undefined {
	const read = (binary as { _cfw_layout?: (which: number) => number } | undefined)?._cfw_layout;
	return typeof read === 'function' ? read.call(binary, 1) >>> 0 : undefined;
}

/** keeps the highest logical peak per path this object has seen, in bytes */
export function recordLogicalPeak(site: object, path: string, bytes: number): void {
	const table = logicalPeaks.get(site) ?? {};
	if (!(path in table) && Object.keys(table).length >= PEAK_PATHS_MAX) return;
	table[path] = Math.max(table[path] ?? 0, bytes);
	logicalPeaks.set(site, table);
}

/** the per-path logical peaks in bytes this object has recorded */
export function logicalPeaksOf(site: object): Record<string, number> {
	return logicalPeaks.get(site) ?? {};
}

/** a byte table as MiB to one decimal, for `/serve-stats` per-route peaks */
export function mibTable(bytes: Record<string, number>): Record<string, number> {
	return Object.fromEntries(
		Object.entries(bytes).map(([key, b]) => [key, Math.round((b / MIB) * 10) / 10])
	);
}

/** @internal drops the module's arena, owner, counts, crossing and hooks so a spec can start from none */
export function resetArenaForTest(): void {
	arena = undefined;
	arenaBytes = 0;
	heldBy = undefined;
	holderDrop = undefined;
	created = 0;
	denied = 0;
	hooks = undefined;
	crossing = undefined;
}

/** @internal the declared maximum the arena's import allows, for a spec that pins the pages */
export const ARENA_DECLARED_MAXIMUM_PAGES = DECLARED_MAXIMUM_PAGES;
