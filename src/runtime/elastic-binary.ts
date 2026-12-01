import type { ElasticArm } from '../do/elastic';

/**
 * The default bundle carries no paged interpreter. `wrangler.paged.jsonc` aliases this module to
 * `elastic-binary-call.ts`, which is the only place the translated wasm is imported, so a worker
 * built from `wrangler.jsonc` never holds its 18.6 MB.
 */
export const elasticArm: ElasticArm | undefined = undefined;
