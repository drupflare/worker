import PHPFactory from '../../.interp/php8.5-worker.unified.mjs';
import layout from '../../.interp/php8.5.unified.json';
import wasmModule from '../../.interp/php8.5.unified.wasm';
import type { ElasticArm } from '../do/elastic';

/** the unified module as a paged arm, over the file `php-binary-raw.ts` imports */
export const elasticArm: ElasticArm | undefined = {
	factory: PHPFactory,
	module: wasmModule as unknown as WebAssembly.Module,
	layout: layout as unknown as ElasticArm['layout']
};
