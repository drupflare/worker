# `scripts/`

The build is `@drupflare/buildsmith`. These scripts cover what a clean checkout needs on top of it: the entry points, the release payload and its publication, and the docs site.

| path                       | what it does                                                                                                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build.ts`                 | `bun run build:local`. Bakes the CMS assets through Buildsmith. `--cms=drupal` selects one CMS, or a comma list.                                                                                      |
| `hydrate.ts`               | `bun run hydrate`. Fills the gitignored `assets/` and `.interp/` from a release payload.                                                                                                              |
| `release/payload.ts`       | `bun run release:payload`. Builds `dist/drupflare-worker-<version>.tar.gz` and its sums for all three CMSs. `--bundles` writes the managed bundle tree and the box bundle from the hydrated checkout. |
| `release/smoke.ts`         | `bun run release:smoke`. Checks the hydrated tree.                                                                                                                                                    |
| `release/event.ts`         | Writes the release manifest and posts the release event. Called by `release.yml`.                                                                                                                     |
| `publish/payload.ts`       | Uploads a payload to the CDN, as a release or as a branch build with `--dev`.                                                                                                                         |
| `publish/bundle.ts`        | Uploads the managed bundle tree to the CDN.                                                                                                                                                           |
| `cdn/payload.ts`           | Bucket, origin and key names shared by the publish scripts.                                                                                                                                           |
| `fetch/interpreter.ts`     | Fetches a phasm interpreter artifact, verifies it and pins it in `interp.lock.json`.                                                                                                                  |
| `fetch/interp-proposal.ts` | Opens or updates the pull request that carries the pin.                                                                                                                                               |
| `docs/`                    | The docs site. See below.                                                                                                                                                                             |

`tsconfig.json` types the directory. `bun run typecheck` checks it with the rest of the repository.

## The Docs Site

`bun run docs:php` puts the PHP reference in `typedoc/php`. `bun run docs:build` runs TypeDoc into `typedoc/api` and renders `docs/`, the README and the technical report into `typedoc/`. `bun run docs:site` renders without TypeDoc and reuses what is there.

`docs/nav.json` lists every page the site links to. It drives the sidebar, the header menus and the pager, and the build fails when a page under `docs/` is missing from it or lists a page that does not exist.

- `nav.ts` reads the manifest and builds the navigation.
- `pages.ts` walks `docs/`, reads titles and writes redirects for the names in `moves.json`.
- `site.ts` renders pages through `docs/template.html`.
- `references.ts` adds the favicon and the links to the generated references.
- `check.ts` (`bun run docs:check`) checks links, anchors, titles, descriptions, Open Graph tags and the sidebar on the built site.
- `fences.ts` (also under `docs:check`) type-checks every `ts` fence against the repository tsconfig. Add `no-check` after the language for a fence that cannot compile.
- `browse.ts` (`bun run docs:browse`) drives Chromium through Playwright over the built site and prints a skip line when Chromium is missing.

To add a page, create the `.md` file with a `# ` title, then add its entry to `docs/nav.json`. To rename a page, add the old name to `moves.json`.

## Archived Machinery

The old build pipeline, its measurement scripts, the census and contrib lanes, and the CMS packers are under `archive/scripts/`. Nothing runs them, and their specs went with them. The figures they produced stay in `TECHNICAL_REPORT.md` and the raw output stays under `experiments/`.
