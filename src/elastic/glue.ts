import type { LogicalHeap } from './pager';

const VIEW_NAMES: Record<string, keyof LogicalHeap['views']> = {
	Int8Array: 'HEAP8',
	Uint8Array: 'HEAPU8',
	Int16Array: 'HEAP16',
	Uint16Array: 'HEAPU16',
	Int32Array: 'HEAP32',
	Uint32Array: 'HEAPU32',
	Float32Array: 'HEAPF32',
	Float64Array: 'HEAPF64'
};

/**
 * What the elastic glue reads from `Module`: the heap itself, for string scans, and the hook that
 * swaps each of the glue's eight heap views for the logical heap's.
 */
export function glueArgs(heap: LogicalHeap): Record<string, unknown> {
	return {
		__folioHeap: heap,
		__folioHeapHook: (view: { constructor: { name: string } }) =>
			heap.views[VIEW_NAMES[view.constructor.name]!]
	};
}
