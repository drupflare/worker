/**
 * PHP 8.5 as a pre-compiled `CompiledWasm` import, with no compression frame.
 *
 * Cloudflare removed the compressed bundle limit on 2026-09-04 (64 MiB uncompressed on both plans),
 * so the brotli frame is gone, and with it `new WebAssembly.Module` and any request-time codegen.
 * The module is the unified build (`scripts/build/unified.ts`): the tuned interpreter with its hot
 * functions cloned behind a mode test. Unpaged it runs the clones' plain path. The same file backs
 * the paged arm in `elastic-binary.ts`, so the bundle holds one copy. The glue keeps the tuned heap
 * growth step (0.05) that the tuned build set.
 * @module
 */

import PHPFactory from '../../.interp/php8.5-worker.unified.mjs';
import wasmModule from '../../.interp/php8.5.unified.wasm';

export { PHPFactory, wasmModule };
