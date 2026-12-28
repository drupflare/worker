/**
 * Builds the generated files from source through Buildsmith.
 *
 * ```sh
 * bun run build:local                  # Drupal, WordPress and Joomla
 * bun run build:local -- --cms=drupal  # one CMS or a comma list
 * bun run build:local -- --no-boot     # skip what only a running worker can bake
 * ```
 */
import { buildWorker, workerArgs } from '@drupflare/buildsmith/hosts/node';
import { resolve } from 'node:path';

await buildWorker(resolve(import.meta.dirname, '..'), workerArgs(process.argv.slice(2)));
