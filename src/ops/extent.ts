import {
	applyExtent,
	planExtent,
	type DlmallocFacts,
	type ExtentPlan
} from '@gmitch215/folio/derived';
import { WASM_PAGE_BYTES } from '../db/heap-store';
import { errorMessage } from '../util/errors';

export { parseImageIndex } from '@gmitch215/folio/boot';

/** the fields `_cfw_layout(n)` answers, in call order */
export const LAYOUT_FIELDS = [
	'heap_base',
	'brk',
	'stack_lo',
	'stack_hi',
	'stack_pointer',
	'mstate',
	'malloc_alignment',
	'data_end',
	'off_top',
	'off_topsize',
	'off_least_addr',
	'off_seg',
	'sizeof_mstate',
	'min_chunk_size',
	'chunk_overhead',
	'chunk_offset'
] as const;

/** the allocator layout a build reports, by field name */
export type ExtentLayout = Record<(typeof LAYOUT_FIELDS)[number], number>;

/** the pages the tuned module's memory import declares as its minimum; a restore may not go below it */
export const INTERPRETER_MINIMUM_PAGES = 1;

/** the part of a binary this module reads: the layout export of a build that has one */
export type LayoutBinary = { _cfw_layout?: (which: number) => number };

/** a plan the bake can apply, with the facts it was made from, or the named reason there is none */
export type ExtentOutcome = { plan: ExtentPlan; facts: DlmallocFacts } | { refused: string };

/** the layout the binary reports, or undefined when it exports none */
export function readLayout(binary: LayoutBinary): ExtentLayout | undefined {
	const read = binary._cfw_layout;
	if (typeof read !== 'function') return undefined;
	const out: Record<string, number> = {};
	LAYOUT_FIELDS.forEach((name, which) => {
		out[name] = read.call(binary, which) >>> 0;
	});
	return out as ExtentLayout;
}

function factsOf(layout: ExtentLayout, sbrkAddress?: number): DlmallocFacts {
	return {
		mstate: layout.mstate,
		offTop: layout.off_top,
		offTopsize: layout.off_topsize,
		offSeg: layout.off_seg,
		// footprint, max_footprint, footprint_limit and mflags sit before the segment record
		offFootprint: layout.off_seg - 16,
		sizeofMstate: layout.sizeof_mstate,
		heapBase: layout.heap_base,
		brk: layout.brk,
		dataEnd: layout.data_end,
		stackHigh: layout.stack_hi,
		sbrkAddress
	};
}

/** how far below the break the probe writes; a value above it would ask `sbrk` for more memory */
const SBRK_PROBE_DROP = 16;

/** the sbrk word of each interpreter found so far; it is a static of the binary */
const sbrkWords = new WeakMap<object, number>();

/**
 * The address of the word `sbrk` keeps its break in, or how many candidates there were.
 *
 * The word is a static of the binary, so it is found once, at the bake or the boot, and a later
 * call reads the cached word back and writes nothing. A scan writes a value below the break,
 * never above it: a value past the end of the Memory makes `_cfw_layout(1)` grow it, which
 * detaches the buffer and leaves the word wrong. The probe write is undone.
 */
export function findSbrkWord(
	binary: Required<LayoutBinary>,
	heap: Uint8Array,
	layout: ExtentLayout
): { address?: number; candidates: number; confirmed: number; cached?: true } {
	const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
	const known = sbrkWords.get(binary);
	if (known !== undefined) {
		if (known + 4 <= layout.heap_base && view.getUint32(known, true) === layout.brk)
			return { address: known, candidates: 1, confirmed: 1, cached: true };
		sbrkWords.delete(binary);
	}
	const probe = layout.brk - SBRK_PROBE_DROP;
	const confirmed: number[] = [];
	let candidates = 0;
	for (let at = 0; at + 4 <= layout.heap_base; at += 4) {
		if (view.getUint32(at, true) !== layout.brk) continue;
		candidates++;
		view.setUint32(at, probe, true);
		try {
			if (binary._cfw_layout(1) >>> 0 === probe) confirmed.push(at);
		} finally {
			view.setUint32(at, layout.brk, true);
		}
	}
	if (confirmed.length === 1) sbrkWords.set(binary, confirmed[0] as number);
	return {
		address: confirmed.length === 1 ? confirmed[0] : undefined,
		candidates,
		confirmed: confirmed.length
	};
}

/** the check names out of folio's refusal message */
function failedChecks(e: unknown): string {
	return /described: (.+)$/.exec(errorMessage(e))?.[1] ?? errorMessage(e);
}

/**
 * Plans the smallest legal memory for the live heap, or says why there is no plan.
 *
 * A binary with no layout export is refused rather than guessed at. `heap` is the whole live
 * memory, not the bytes up to the break.
 */
export function planInterpreterExtent(binary: LayoutBinary, heap: Uint8Array): ExtentOutcome {
	if (typeof binary._cfw_layout !== 'function') return { refused: 'no layout export' };
	const layout = readLayout(binary);
	if (!layout) return { refused: 'no layout export' };
	const sbrk = findSbrkWord(binary as Required<LayoutBinary>, heap, layout);
	if (sbrk.address === undefined)
		return {
			refused: `sbrk word not unique (${sbrk.confirmed} confirmed of ${sbrk.candidates})`
		};
	const facts = factsOf(layout, sbrk.address);
	try {
		return { plan: planExtent(heap, facts), facts };
	} catch (e) {
		return { refused: `checks failed: ${failedChecks(e)}` };
	}
}

/** the image of the planned size, with every word the allocator needs rewritten */
export function extentImage(heap: Uint8Array, plan: ExtentPlan): Uint8Array {
	return applyExtent(heap, plan);
}

/**
 * Checks a restored heap: the break sits at the image's size and the seven allocator checks hold.
 * Returns the reason it does not, or undefined.
 */
export function verifyExtent(
	binary: LayoutBinary,
	heap: Uint8Array,
	targetPages: number
): string | undefined {
	const layout = readLayout(binary);
	if (!layout) return 'no layout export';
	if (layout.brk !== targetPages * WASM_PAGE_BYTES)
		return `break is ${layout.brk}, the image is ${targetPages * WASM_PAGE_BYTES}`;
	try {
		planExtent(heap, factsOf(layout));
	} catch (e) {
		return `checks failed: ${failedChecks(e)}`;
	}
	return undefined;
}
