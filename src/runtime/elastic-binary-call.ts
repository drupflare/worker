import PHPFactory from '../../.interp/php8.5-worker.elastic.mjs';
import layout from '../../.interp/php8.5.elastic-call.json';
import wasmModule from '../../.interp/php8.5.elastic-call.wasm';
import type { ElasticArm } from '../do/elastic';

/** the call-shaped translation of the tuned interpreter, with the glue patched to read a logical heap */
export const elasticArm: ElasticArm | undefined = {
	factory: PHPFactory,
	module: wasmModule as unknown as WebAssembly.Module,
	layout: layout as unknown as ElasticArm['layout']
};
