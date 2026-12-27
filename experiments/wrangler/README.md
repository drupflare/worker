# Measurement configs

These are **not deployable and not maintained.** They are the wrangler configs used to take
measurements recorded in `TECHNICAL_REPORT.md`, kept so a number can be reproduced. The deployable
config is the single `wrangler.jsonc` at the repo root. The probe workers and the 8.3 seams these
configs used to name were deleted on 2026-12-26; they are in git history.

Wrangler resolves `main`, `assets.directory` and `alias` relative to the config file, so each of
those fields carries the `../../` prefix:

```jsonc
"main": "../../src/site.ts",
"assets": { "directory": "../../assets", "binding": "ASSETS" },
"alias": { "./runtime/php-binary.js": "../../src/runtime/php-binary-raw.ts" }
```

The `alias` **key** is the import specifier `src/site-do.ts` writes and does not move with the config.

| config | main | what it measures |
| --- | --- | --- |
| `wrangler.site.jsonc`, `wrangler.trim.jsonc`, `wrangler.edge-site.jsonc` | `src/site.ts` | the serving path; `trim` mounts `.trim-assets` and `edge-site` mounts `.edge-assets` in place of `assets/` |
| `wrangler.img.jsonc`, `wrangler.noimg.jsonc`, `wrangler.lanes.jsonc`, `wrangler.opcache.jsonc`, `wrangler.pool.jsonc`, `wrangler.rig.jsonc` | `src/site.ts` | the unified interpreter (`php-binary-raw.ts`); the variant is in the config's name, and its purpose is not recorded here |
| `wrangler.bench.jsonc`, `wrangler.freesite.jsonc`, `wrangler.p36.jsonc`, `wrangler.writes.jsonc` | `src/site.ts` | the 8.5 seam `php-binary-85.ts` (brotli frame) |
| `wrangler.ceiling.jsonc` | `scripts/measure/arm-ceiling.ts` | the arm ceiling worker |
| `wrangler.fanout.jsonc` | `scripts/measure/fanout-probe.ts` | the subrequest fan-out ceiling, read by `scripts/measure/pool-curve.ts` and `arm-ceiling.ts` |
| `wrangler.gen.jsonc`, `wrangler.loadgen.jsonc` | `scripts/measure/loadgen-worker.ts` | load generators |
| `wrangler.energy-probe.jsonc`, `wrangler.vps-container.jsonc` | `scripts/measure/vps/container-worker.ts` | the container arm for the VPS comparison |
| `wrangler.tail.jsonc` | `src/ops/tail-worker.ts` | **the file is deleted; the config cannot build.** Kept as a record of the Tail Worker |

Verify a config by dry run, which builds and resolves everything but never touches the account:

```sh
bunx wrangler deploy --dry-run -c experiments/wrangler/wrangler.site.jsonc
```

`wrangler.edge-site.jsonc` and `wrangler.trim.jsonc` need a generated asset directory that is not
committed. Build it with `bash scripts/stage-edge-assets.sh` first, or the dry run fails on a missing
`assets.directory`.

Every deploy these configs produced was torn down, and a measurement deploy used a `cfw-*` or
`drupal-cfw-*` name.
