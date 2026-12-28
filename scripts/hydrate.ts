/**
 * Makes the checkout deployable: leaves a complete one alone, loads a release payload, else builds
 * from source. `wrangler.jsonc` runs it before every `dev` and `deploy`.
 *
 * ```sh
 * bun run hydrate                        # the payload for this version
 * bun run hydrate -- --tag=v1.1.0        # another release
 * bun run hydrate -- --from-source       # build it here
 * bun run hydrate -- --force --from=dist/drupflare-worker-1.1.0.tar.gz
 * ```
 */
import { hydrateWorkerRuntime, workerArgs } from '@drupflare/buildsmith/hosts/node';
import { resolve } from 'node:path';

await hydrateWorkerRuntime(resolve(import.meta.dirname, '..'), workerArgs(process.argv.slice(2)));
