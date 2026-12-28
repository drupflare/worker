# Upgrading Drupal Core

Changing the core version means updating `drupal/core` in `composer.lock`, then rebuilding every
artifact made from it. Buildsmith bakes from the lock, so the rebuild picks up the new core.

## The Sequence

```sh
composer update drupal/core --with-all-dependencies --lock
bun run build:local -- --cms=drupal
```

## What A Patch Release Moves

The archived `tree-diff.mjs` (under `archive/scripts/`) hashed a tree and planned the objects a rollout has to move. Example, 11.4.4
to 11.4.5:

| set                                  | count |
| ------------------------------------ | ----- |
| pack objects to upload               | 209   |
| pack objects to delete               | 0     |
| fraction of the 11,024-file pack set | 1.90% |
| static assets that also change       | 2     |

The 209 are 93 `.info.yml` version stamps, 86 files under `vendor/`, 28 PHP classes under `core/`
and two `core/*.json`. **Zero `*.routing.yml`, zero `.install`, zero `config/schema/*.yml`, zero
`config/{install,optional}/*.yml`, zero `*.post_update.php` and zero `*.services.yml`**, so this
release is the code-only case, and no route, schema or config default moved.

**`tree-diff.mjs` cannot see the static half.** Its `SHIPPED` regex matches the extensions the PHP
packs carry, which leaves out `css` and `js`, because the static copy serves those. Diffed
separately, 11 browser-fetchable files changed, of which two match the static copy's `SERVED`
set and therefore ship: `core/misc/ajax.js` and `core/misc/details.js`. Read `objectsToUpload` as the
pack half of a rollout, with the static half counted separately.

## The Two Rows Nothing Regenerates

`sql` reads `assets/drupal/site.sqlite` verbatim. Two of its prefilled rows embed the core version,
both at `expire = -1`:

| bin               | cid                    | bytes  |
| ----------------- | ---------------------- | ------ |
| `cache_discovery` | `library_info:olivero` | 89,184 |
| `cache_data`      | `fonts:olivero:...`    | 630    |

The version in them is the `?v=` cache-buster Drupal appends to every asset URL. Across repeated
core swaps, `site.sqlite` came out byte-identical to the committed one. **A core upgrade does not
change these rows**, so after a patch that changes `core/misc/ajax.js`, the site serves new bytes at
`/core/misc/ajax.js` while the query string still carries the old version.

The correction is a cache invalidation: delete both rows and Drupal rebuilds them, at the cost of one
discovery pass on the first render. `scripts/bake/collectors.php` (now under `archive/`) produced them, and it is not
wired into `build:local`. It reads `<root>/sites/default/files/.sqlite`, which the `site` step does
not create (that step writes `sites/build/files/build-site.sqlite`), and it writes into the build
database, from which the rows were copied by hand into `site.sqlite`.

`bun run release:payload` builds the payload the fast route downloads. It also reports whether the
bundle fits the 64 MiB ceiling.
