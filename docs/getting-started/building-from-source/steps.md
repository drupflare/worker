# The Steps

`bun run build:local` builds every artifact from source through
[Buildsmith](https://github.com/drupflare/buildsmith). It builds Drupal, WordPress and Joomla;
`--cms=drupal`, or a comma list, builds only the ones named.

| step          | produces                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `interpreter` | `.interp/`: the PHP binary and glue, the brotli frame, the tuned and unified builds             |
| `bake`        | the driver map, the per-file pack, static assets, aggregates, the database, its chunks and Twig |
| `boot`        | `assets/bootimage/`, `assets/prefill.json` and the spool scripts, from a local `wrangler dev`   |

Buildsmith bakes each CMS from the versions its `composer.lock` names. No source tree is fetched
into the repository first, and the wasm-runtime patches to core are applied during the bake
(`src/cms/drupal/core-patches.ts` in Buildsmith).

PHP runs as wasm, so a source build needs no PHP, Composer or Docker.

The pack and driver strip PHP comments as they write. Docblocks that carry an annotation tag, and
every docblock in a `.install` file, are kept because Drupal reads them at run time, and line numbers
do not move. The site is installed from the same stripped files, so the Twig cache it records matches
the files the Worker reads.

## The Interpreter

The binary and its glue come from the public CDN, verified against `interp.lock.json`, and need no
credential. The brotli frame, the tuned build and the unified build are made from them, and the
unified build has to reproduce `config/unified.lock.json`.

## Related

- [Build Order and Caching](build-order.md): what runs first, what is kept and how to rebuild.
