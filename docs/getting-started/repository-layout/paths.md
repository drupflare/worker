# Tracked and Generated Paths

Which paths the repository tracks, which it generates, and what each top-level directory holds.

## Tracked Against Untracked

A deploy reads `src/`, `assets/` and `.interp/`. The rest of the untracked bulk is build input,
measurement state, or regenerable output.

**Measure the counts rather than reading them here.** `git ls-files | wc -l` and `du -sh` are the
instruments. The shape of the table is what is meant to last; the numbers in it go stale.

| path                | size | tracked | how it arrives on a clean clone                                              | delete?          |
| ------------------- | ---- | ------- | ---------------------------------------------------------------------------- | ---------------- |
| `src/`              | 4.5M | yes     | committed                                                                    | no               |
| `tests/`            | 6.0M | yes     | committed                                                                    | no               |
| `scripts/`          | 17M  | yes     | committed                                                                    | no               |
| `docs/`             | 1.1M | yes     | committed                                                                    | no               |
| `assets/`           | 207M | 5 files | `bun run hydrate`; `bun run build:local` in full                             | no               |
| `.interp/`          | 251M | no      | `bun run hydrate`; `bun run build:local` in full                             | no               |
| `.siblings/`        | --   | no      | `bun run build:local`, only when the modules are not checked out beside this | yes, regenerable |
| `drupal-src/`       | 173M | no      | nothing in this repository writes it; the fetch script is archived           | no               |
| `experiments/`      | 316K | yes     | committed                                                                    | no               |
| `.pack-backup/`     | 7.2M | no      | none; the archived `bake/pack.ts` wrote it                                   | no               |
| `.contrib-fixture/` | 38M  | no      | none; the archived contrib lane wrote it                                     | yes              |
| `.trim-assets/`     | 37M  | no      | none; the archived `scripts/stage-edge-assets.sh` wrote it                   | no               |
| `typedoc/`          | 37M  | no      | `bun run docs:build`                                                         | yes, regenerable |
| `coverage/`         | --   | no      | `bun run test:coverage`                                                      | yes, regenerable |
| `dist/`             | 74M  | no      | `bun run release:payload`                                                    | yes, regenerable |
| `.wrangler/`        | 209M | no      | any `wrangler dev` or vitest run                                             | yes, regenerable |
| `node_modules/`     | 950M | no      | `bun install`                                                                | yes, regenerable |

`.wrangler/` grows with every `wrangler dev` session and vitest run, and nothing prunes it. Delete it
when disk space matters.

`docker/` holds two rigs, which are unrelated. `compose.yml` is the nine-service integration rig
(GreenMail, Postgres, MySQL, Redis, syslog, Gitea, Forgejo, Keycloak, GitLab). `vps.yml` with
`docker/vps/` is the comparison arm: nginx and PHP 8.5 FPM running the same Drupal tree and the
same `assets/drupal/site.sqlite` this project serves, so a measurement isolates the runtime. The arm
mounts the tracked database read-only and copies it, because SQLite writes to the file it reads.

## `docs/`

`docs/` holds seven folders: `getting-started/`, `operating/`, `architecture/`, `configuration/`,
`security/`, `impact/` and `audiences/`. Each has an `index.md` that lists its pages, and a page
longer than about 250 lines becomes a folder of its own with an `index.md` and sibling pages.
`docs/operating/recovery.md` publishes as `operating/recovery.html`, and a folder's index publishes
as `<folder>/index.html`. `docs/README.md` is a map for the repository and is not published.

`docs/nav.json` lists every page once, in groups that follow the folders, with a one-sentence
description for each. The sidebar, the header menus, the home page cards and each page's description
come from it, and the build fails when a page is missing from it or it lists a page that does not
exist. Each page's contents list holds its `##` headings only. A new page goes in the folder it
belongs to, needs a `# ` title and an entry in `docs/nav.json`. A new folder needs an `index.md` and
a group or section in `docs/nav.json`. Sidebar links to other sites, such as the sibling
repositories, are entries with a `url` in the same file.

Moving or splitting a page means adding its old name to `scripts/docs/moves.json`, which writes a
redirect page at the old URL. An entry is a new page name, or `{ "to": ..., "anchors": { ... } }`
where `anchors` sends a heading that moved to another page to that page, so a link to the heading
keeps working. Fix every link to the old path as well.
`tests/node/docs-site.spec.ts` fails on a folder with no index, a page with no title or description,
a page missing from the manifest, a moved page with no redirect, a redirect or anchor that does not
resolve, and a relative link that does not resolve. `bun run docs:check` reads the built site, and
`bun run docs:browse` drives it in a browser; `scripts/README.md` describes both.

## `experiments/`

53 files and 191,428 bytes in the working tree on 2026-12-26 (`find experiments -type f`; `du` reads 316K on disk). **20 wrangler
configs** sit under `experiments/wrangler/`, with that directory's `README.md`. The rest are the
`elastic-tier/` and `unified-elastic/` builds and probes, and `bootphase/`, which holds the data files
from the boot-phase sweeps. The `arena/`, `duration/` and `binary/` directories and the loose
`probe-o3mbsjlj.ts` were removed on 2026-12-26. The directory is kept for reproduction and is not
maintained. `.prettierignore` excludes it from formatting.

## `assets/core/`

24 MB, 4,028 files, produced by `bun run build:local`. It is the
browser-fetchable half of the Drupal tree (`css`, `js`, fonts and images under `core/`) copied to
where Workers Assets serves it at the `/core/**` URLs Drupal already emits.

All three PHP packers skip those extensions, because PHP never opens them. Nothing serves a file out
of the PHP MEMFS over HTTP, so these files reach the browser only through this directory. Workers
Assets content-hashes, caches and compresses what it serves, and a cache hit never reaches the Worker.

`assets/.assetsignore` denies by default and negates `/core/`. `tests/unit/runtime/assets-ignore.spec.ts`
asserts that the negation reaches into the directory and that every `/core/**` URL a prefilled page
references answers 200. The tracked `assets/_headers` sets the cache lifetimes of that tree; see
Static Asset Cache Lifetimes in `docs/configuration/index.md`.

## `vendor/`

`vendor/` held hand-built php-wasm arms for the 8.3 probe builds and is no longer in the tree. Nothing
reads it: the shipping interpreter is `.interp/`, aliased through `src/runtime/php-binary-raw.ts`. The
directory was moved to the Trash on 2026-12-26, and `src/probes/` went with it.

The files are in `drupflare-cdn` under the same paths, each matching on size and on
ETag-against-md5. To restore one:

```sh
bunx wrangler r2 object get drupflare-cdn/<path> --remote --file=<path>
```

## `drupal-src/`

A Drupal tree for the PHP tooling. The build does not read it: Buildsmith bakes Drupal from the
versions in `composer.lock`, and nothing in this repository writes the tree now. `phpstan.neon` still
bootstraps from it, so `bun run analyze:php` needs a copy in place to resolve `\Drupal\...` classes.

## `.siblings/`

`bun run build:local` packs the driver modules from the `drupflare/drupflare`, `drupflare/rom` and
`drupflare/stream-http` sources into `assets/driver.json`: the sibling checkouts by default, or the
paths CI names. **The repository keeps no copy of the modules.**

Composer never runs on the edge, so a `composer require` ships nothing: the packed tree is the vendor
directory, and the packed copy is what executes. `composer.json` records provenance and lets a
developer resolve the packages normally. Both packages are on Packagist as `drupflare/rom` and
`drupflare/drupflare`.
`tests/node/pack/driver-pack.spec.ts` rebuilds `assets/driver.json` from the modules on disk and compares byte
for byte, so a stale pack fails the gate.

The packer takes an allow-list of module-shaped paths (`src`, `.info.yml`, `.install`, `.module`,
`.services.yml`), because a module repository is not a module and walking a checkout wholesale would
pull `node_modules/`, `vendor/` and `coverage/` into the bundle. The machine name comes from the
mount rather than the directory: `../rom` provides `cfw_do_sqlite`.

Each of the three is resolved as `DRUPFLARE_SRC` / `ROM_SRC` / `STREAM_HTTP_SRC`, then `../<name>`, then
`.siblings/<name>`. CI sets the environment variables and checks the repositories out under `.siblings/`;
`bun run build:local` clones into the same paths, and only the ones that are not already there.
