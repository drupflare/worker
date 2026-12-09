import PHPFactory from './in/php8.5-worker.unified.mjs';
import layout from './in/unified-layout.json';
import wasmModule from './in/unified.wasm';

/** the one module as a paged arm: the same bytes the default seam runs, plus the layout the pager reads */
export const unifiedArm = {
	factory: PHPFactory,
	module: wasmModule as unknown as WebAssembly.Module,
	layout: layout as unknown as Parameters<typeof Object>[0]
};
