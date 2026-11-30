import { describe, expect, it } from 'vitest';
import {
	extentImage,
	LAYOUT_FIELDS,
	planInterpreterExtent,
	readLayout,
	verifyExtent,
	type LayoutBinary
} from '../../../src/ops/extent';

const PAGE = 65_536;
const SBRK = 0x500;
const HEAP_BASE = 0x20000;
const MSTATE = 0x10000;
const FOOT = 40;

/** a heap whose top chunk starts at `top`, in `pages` pages, with the state dlmalloc keeps */
function heap(top: number, pages = 8): Uint8Array {
	const memory = new Uint8Array(pages * PAGE);
	const v = new DataView(memory.buffer);
	const brk = pages * PAGE;
	const topsize = brk - FOOT - top;
	v.setUint32(MSTATE + 24, top, true);
	v.setUint32(MSTATE + 12, topsize, true);
	v.setUint32(MSTATE + 448, HEAP_BASE, true);
	v.setUint32(MSTATE + 448 + 4, brk - HEAP_BASE, true);
	v.setUint32(MSTATE + 432, brk - HEAP_BASE, true);
	v.setUint32(top + 4, topsize | 1, true);
	v.setUint32(brk - 36, FOOT, true);
	v.setUint32(SBRK, brk, true);
	memory.fill(0xab, 0x30, 0x80);
	return memory;
}

/** the layout export of a build whose break lives at `SBRK`, read from whatever memory it runs over */
function binaryOver(memory: Uint8Array): LayoutBinary {
	const fields: Record<string, number> = {
		heap_base: HEAP_BASE,
		stack_lo: 0x9004,
		stack_hi: HEAP_BASE,
		stack_pointer: HEAP_BASE,
		mstate: MSTATE,
		malloc_alignment: 8,
		data_end: 0x9000,
		off_top: 24,
		off_topsize: 12,
		off_least_addr: 16,
		off_seg: 448,
		sizeof_mstate: 472,
		min_chunk_size: 16,
		chunk_overhead: 4,
		chunk_offset: 8
	};
	return {
		_cfw_layout: (which) => {
			const name = LAYOUT_FIELDS[which]!;
			if (name === 'brk')
				return new DataView(memory.buffer, memory.byteOffset).getUint32(SBRK, true);
			return fields[name]!;
		}
	};
}

const plan = (memory: Uint8Array) => planInterpreterExtent(binaryOver(memory), memory);

describe('the layout a binary reports', () => {
	it('reads every field in call order', () => {
		const layout = readLayout(binaryOver(heap(0x30000)));
		expect(Object.keys(layout!)).toEqual([...LAYOUT_FIELDS]);
		expect(layout!.heap_base).toBe(HEAP_BASE);
		expect(layout!.brk).toBe(8 * PAGE);
	});

	it('is undefined for a binary with no layout export, and the plan says so', () => {
		expect(readLayout({})).toBeUndefined();
		expect(planInterpreterExtent({}, heap(0x30000))).toEqual({ refused: 'no layout export' });
	});
});

describe('planning the smallest memory', () => {
	it('keeps the top chunk and its fencepost and drops the rest', () => {
		const memory = heap(0x30000);
		const out = plan(memory);
		if ('refused' in out) throw new Error(out.refused);
		expect(out.plan.targetPages).toBe(4);
		expect(out.plan.reduction).toBe(4 * PAGE);
		expect(out.facts.sbrkAddress).toBe(SBRK);
		expect(Object.values(out.plan.checks).every(Boolean)).toBe(true);
	});

	it('leaves the sbrk word as it found it after the probe', () => {
		const memory = heap(0x30000);
		plan(memory);
		expect(new DataView(memory.buffer).getUint32(SBRK, true)).toBe(8 * PAGE);
	});

	it('rewrites the break, the top chunk and the fencepost in the image', () => {
		const memory = heap(0x30000);
		const out = plan(memory);
		if ('refused' in out) throw new Error(out.refused);
		const image = extentImage(memory, out.plan);
		const v = new DataView(image.buffer);
		const topsize = 4 * PAGE - FOOT - 0x30000;
		expect(image.length).toBe(4 * PAGE);
		expect(v.getUint32(SBRK, true)).toBe(4 * PAGE);
		expect(v.getUint32(MSTATE + 12, true)).toBe(topsize);
		expect(v.getUint32(0x30004, true)).toBe(topsize | 1);
		expect(v.getUint32(4 * PAGE - 36, true)).toBe(FOOT);
		expect(image[0x30]).toBe(0xab);
	});

	it('plans a heap that cannot shrink as a plain copy', () => {
		const memory = heap(8 * PAGE - 100);
		const out = plan(memory);
		if ('refused' in out) throw new Error(out.refused);
		expect(out.plan.reduction).toBe(0);
		expect(extentImage(memory, out.plan)).toEqual(memory);
	});
});

describe('the refusals', () => {
	it('refuses when no word below the heap holds the break', () => {
		const memory = heap(0x30000);
		new DataView(memory.buffer).setUint32(SBRK, 0, true);
		const base = binaryOver(memory);
		// the break lives outside memory here, so no word below the heap can hold it
		const outside: LayoutBinary = {
			_cfw_layout: (which) => (which === 1 ? 8 * PAGE : base._cfw_layout!(which))
		};
		expect(planInterpreterExtent(outside, memory)).toEqual({
			refused: 'sbrk word not unique (0 confirmed of 0)'
		});
	});

	it('ignores a word that holds the break but does not move it', () => {
		const memory = heap(0x30000);
		new DataView(memory.buffer).setUint32(0x600, 8 * PAGE, true);
		const out = plan(memory);
		expect('plan' in out && out.facts.sbrkAddress).toBe(SBRK);
	});

	it('refuses when two words both move the break', () => {
		const memory = heap(0x30000);
		new DataView(memory.buffer).setUint32(0x600, 8 * PAGE, true);
		const base = binaryOver(memory);
		const both: LayoutBinary = {
			_cfw_layout: (which) => {
				const view = new DataView(memory.buffer);
				return which === 1
					? Math.max(view.getUint32(SBRK, true), view.getUint32(0x600, true))
					: base._cfw_layout!(which);
			}
		};
		expect(planInterpreterExtent(both, memory)).toEqual({
			refused: 'sbrk word not unique (2 confirmed of 2)'
		});
	});

	const corrupt: [string, (v: DataView, memory: Uint8Array) => void][] = [
		['segmentBase', (v) => v.setUint32(MSTATE + 448, HEAP_BASE + 16, true)],
		['segmentEnd', (v) => v.setUint32(MSTATE + 452, 1234, true)],
		['topEnd', (v) => v.setUint32(MSTATE + 12, 5000, true)],
		['topHeader', (v) => v.setUint32(0x30004, 7, true)],
		['footprint', (v) => v.setUint32(MSTATE + 432, 99, true)],
		['fencepost', (v) => v.setUint32(8 * PAGE - 36, 0, true)],
		['topInSegment', (v) => v.setUint32(MSTATE + 24, 0x100, true)]
	];

	it.each(corrupt)('refuses a heap that fails the %s check', (name, edit) => {
		const memory = heap(0x30000);
		edit(new DataView(memory.buffer), memory);
		const out = plan(memory);
		expect('refused' in out && out.refused).toMatch(/^checks failed: .*/);
		expect('refused' in out && out.refused).toContain(name);
	});
});

describe('verifying a restored heap', () => {
	const restored = () => {
		const memory = heap(0x30000);
		const out = plan(memory);
		if ('refused' in out) throw new Error(out.refused);
		return extentImage(memory, out.plan);
	};

	it('passes a heap restored at its target', () => {
		const image = restored();
		expect(verifyExtent(binaryOver(image), image, 4)).toBeUndefined();
	});

	it('passes the same heap in a larger memory', () => {
		const image = restored();
		const larger = new Uint8Array(6 * PAGE);
		larger.set(image);
		expect(verifyExtent(binaryOver(larger), larger, 4)).toBeUndefined();
	});

	it('names a break that is not at the image size', () => {
		const image = restored();
		expect(verifyExtent(binaryOver(image), image, 5)).toMatch(
			/^break is 262144, the image is 327680/
		);
	});

	it('names an allocator check that fails', () => {
		const image = restored();
		new DataView(image.buffer).setUint32(0x30004, 7, true);
		expect(verifyExtent(binaryOver(image), image, 4)).toMatch(/^checks failed: .*topHeader/);
	});

	it('refuses a binary with no layout export', () => {
		const image = restored();
		expect(verifyExtent({}, image, 4)).toBe('no layout export');
	});
});
