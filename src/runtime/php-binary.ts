/**
 * The binary seam other code imports. `wrangler.jsonc` aliases this specifier to
 * `php-binary-raw.ts`, so the shipping bundle takes the unified interpreter from there; an
 * unaliased import gets the same one.
 */
export { PHPFactory, wasmModule } from './php-binary-raw';
