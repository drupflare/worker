# Build Order and Caching

What a source build runs first, what it keeps between runs and how to rebuild part of it.

## Why The Order Is The Order

- The bake resolves each CMS from `composer.lock` and installs the site from that source.
- The driver map is packed in the same bake, into `assets/driver.json`, from the driver sources.
- The boot images and prefilled pages come last, because they are taken from the running Worker.

## Caching

| kept                        | reused while                                  | rebuild with                     |
| --------------------------- | --------------------------------------------- | -------------------------------- |
| `.interp/` downloads        | each matches its digest in `interp.lock.json` | delete the file                  |
| `.interp/php8.5.wasm.br`    | it decompresses to the binary beside it       | delete the file                  |
| `../bake-cache/store`       | each package's digest still matches the lock  | delete `../bake-cache`           |
| the installed site database | nothing the install reads has changed         | delete `../bake-cache/snapshots` |

Without a sibling checkout, the driver sources come from `master`, fetched into `../bake-cache`. CI
names its own checkouts through `DRUPFLARE_SRC`, `ROM_SRC` and `STREAM_HTTP_SRC`.

## Rebuilding Only Part Of It

```sh
bun run build:local -- --cms=joomla # one CMS
bun run build:local -- --no-boot    # skip what needs a running Worker
```

The boot step runs `wrangler dev` on port 8801. A claim that stops answering is retried on a fresh
server, four times in all.
