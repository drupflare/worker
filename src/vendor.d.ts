/**
 * The `.wasm` import (wrangler's `CompiledWasm` rule); kept out of `src/runtime/`, which is in the
 * coverage include list.
 */
declare module '*.wasm' {
	const wasmModule: WebAssembly.Module;
	export default wasmModule;
}

/**
 * The root `composer.lock` as text (wrangler's `Text` rule), which `src/ops/composer/shipped-lock.ts` parses
 * so the lock is the one place the shipped versions are written.
 */
declare module '*.lock' {
	const text: string;
	export default text;
}

/**
 * A zstd frame, wrangler's `Data` rule; `tests/node/clean-checkout.spec.ts` requires the declaration.
 */
declare module '*.zst' {
	const bytes: ArrayBuffer;
	export default bytes;
}

/**
 * The brotli frame `src/runtime/php-binary-85.ts` imports (same `Data` rule as `*.zst`); not the
 * shipping seam.
 */
declare module '*.br' {
	const bytes: ArrayBuffer;
	export default bytes;
}

/**
 * The emscripten glue (`MODULARIZE=1` shape, what `PhpBase` calls) shipped beside a `.wasm`.
 *
 * `vendor/` and `assets/` are gitignored, so on CI the specifier resolves to nothing. Matches every
 * `.mjs` under `src/`, all of which are glue of this shape.
 */
declare module '*.mjs' {
	const factory: (moduleArg?: object) => Promise<any>;
	export default factory;
}

/**
 * The root `package.json`, of which `src/ops/discovery.ts` reads only the `schema` field.
 */
declare module '*/package.json' {
	export const schema: { version: number; accepts: number };
}

/** anachron's compiled rewriter, imported by path for a list its index leaves out */
declare module '*/anachron/dist/syntax-rewriter.js' {
	export const D7_ARRAY_CALLS: string[];
}

/** the interpreter pin, of which `src/do/isolate.ts` reads only the file shas */
declare module '*/interp.lock.json' {
	const lock: { files: { path: string; sha256: string }[] };
	export default lock;
}

/** the layout the unified interpreter's build writes beside its module; a clean clone has none */
declare module '*/php8.5.unified.json' {
	const layout: Record<string, unknown>;
	export default layout;
}

/**
 * JSPI as the probes read it; absent from `lib.dom` and workers-types (flagged proposal), so guard
 * every use with `typeof`.
 */
declare namespace WebAssembly {
	/** wraps a JS function so a wasm call into it suspends the wasm stack */
	class Suspending {
		constructor(fn: (...args: any[]) => unknown);
	}
	/** wraps a wasm export so calling it returns a promise */
	function promising(fn: Function): (...args: any[]) => Promise<any>;
	/** thrown when a suspension is attempted with no promising frame below it */
	const SuspendError: ErrorConstructor;
}
