<div style="display: flex; align-items: center; flex-direction: column;" align="center">
    <img align="center" style="align-self: center; max-width: 256px" src="https://cdn.drupflare.com/drupflare.png" width="30%" alt="" />
    <h1 style="text-align: center;">Drupflare</h1>
    <p style="text-align: center;">Drupal and WordPress on Cloudflare Workers</p>
    <div align="center">
        <img src="https://img.shields.io/github/v/release/drupflare/worker" alt="release">
        <img src="https://img.shields.io/github/license/drupflare/worker" alt="license">
        <img src="https://img.shields.io/github/stars/drupflare/worker?style=flat" alt="stars">
        <img src="https://img.shields.io/github/commit-activity/t/drupflare/worker?color=violet" alt="commit activity">
        <img src="https://img.shields.io/github/actions/workflow/status/drupflare/worker/build.yml?label=build" alt="build">
        <img src="https://img.shields.io/github/actions/workflow/status/drupflare/worker/prettier.yml?label=prettier" alt="prettier">
        <img src="https://img.shields.io/codecov/c/github/drupflare/worker" alt="codecov">
    </div>
</div>

---

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/drupflare/worker)

**Drupal 11 and WordPress running on Cloudflare Workers.** No VPS, no container, no origin server. PHP 8.5
executes as WebAssembly inside a Durable Object, with the Durable Object's own SQLite as the
database. PHP 8.5 is what ships, with no extension dropped to fit. Drupal is the CMS the project
certifies against real codebases; WordPress renders, logs in, serves its admin and REST API, and
manages plugins from a Durable Object, and has been measured on deployed workers. Joomla has local
proofs and no running site. See [WordPress](docs/architecture/wordpress.md).

The interpreter ships as a raw WebAssembly module that the platform compiles ahead of time, so
startup costs a few milliseconds. A paid site holds its interpreter warm between requests; a quiet
free site pays a cold boot unless it opts into warming. See [Free vs Paid](docs/impact/economics/free-vs-paid/index.md).

A site is one Durable Object by default and does not have to be. `REPLICA_COUNT` gives it read
replica lanes, each a separate object filled from the primary and kept current by a replication log,
so an authenticated read workload scales past one thread. See [Replica Lanes](docs/operating/replica-lanes.md).

---

## 📋 Table of Contents

- [Why](#-why)
- [How It Works](#-how-it-works)
- [What It Runs](#-what-it-runs)
- [Getting Started](#-getting-started)
- [Impact](#-impact)
- [Documentation](#-documentation)
- [Contributing](#-contributing)
- [License](#-license)

---

## 🎯 Why

A small Drupal or WordPress site is a strange thing to host. It needs a webserver, a PHP runtime, a database, a
cache, a CDN, backups, and someone to apply security patches, and it serves almost entirely
anonymous, cacheable traffic. The infrastructure is sized for the 1% of requests that render.

Drupflare inverts that. The 99% is served from Cloudflare's edge cache, the next slice from a
Durable Object's SQLite, and only a miss reaches PHP at all. There is nothing to patch at the OS
level, nothing to keep running, and no origin to go down.

The comparison is $5 against a VPS plus CDN, backups, monitoring and patching labour. The labour is
the part that does not scale down.

---

## 🔧 How It Works

A request stops at the first layer that can answer it.

```mermaid
flowchart TD
    A[Request] --> B{Static asset?}
    B -- yes --> C[Workers Assets]
    B -- no --> D{Edge cache hit?}
    D -- yes --> E[Edge cache]
    D -- no --> F{Stored page?}
    F -- yes --> G[Durable Object page cache]
    F -- no --> H[PHP renders in the Durable Object]
    H --> I[Fills the caches above]
```

Workers Assets answers `/core/**` without reaching the Worker. About 85% of the remaining traffic
comes from the edge cache with no Durable Object request, about 14% from the object's stored HTML
with no PHP, and about 1% renders. Authenticated pages skip the shared caches and are answered from a
compiled plan or by the object.

- **A purpose-built PHP wasm binary.** Every extension Drupal needs is statically linked, because
  workerd forbids the runtime wasm codegen that a dynamic linker needs. The toolchain is
  [`drupflare/phasm`](https://github.com/drupflare/phasm).
- **PHP inside the Durable Object.** `ctx.storage.sql` is synchronous only from within the object,
  and PHP's database calls block.
- **A Drupal database driver.** `cfw_do_sqlite`, from [`rom`](https://github.com/drupflare/rom),
  replaces everything in Drupal's database layer that assumed PDO and a file on disk.
- **A WordPress database seam.** A `wpdb` subclass sends WordPress's MySQL to a translator on the
  host, which runs it on the object's SQLite. 2,372 of 2,372 captured statements replay against
  pinned MySQL.
- **Divisibility.** First-run migration runs in JavaScript, in chunks that each finish inside one
  invocation.

[Architecture](docs/architecture/index.md) covers static assets, self-repair and each layer in detail.

---

## 🧩 What It Runs

- **Drupal core**, at the version `composer.lock` pins, with four contributed modules in the pack: `admin_toolbar`, `ctools`, `pathauto` and `token`.
- **PHP 8.5** with 27 loaded extensions and stand-ins for curl, openssl, zip, exif, fileinfo and
  xmlwriter; see [Limitations](docs/architecture/limitations.md). The interpreter starts at 64 MiB of linear
  memory, and a boot after a dropped interpreter reuses its memory instead of allocating a second
  heap.
- **A database** in the object's own SQLite, created at first boot by replaying the packed
  `assets/drupal/site.sqlite` through the `cfw_do_sqlite` driver.
- **Real codebases.** 30 codebases pinned in `config/corpus.yml`, three of them Drupal 7, are
  scored on 13 capabilities; see [Compatibility](docs/architecture/compatibility.md). In the latest
  local certification pass, 6 hold Certified (farmos, thunder, govcms, localgov_microsites,
  simple_oauth_21 and lagoon_cachebackend) and mantle2 is deployed. A codebase earns Certified with
  three consecutive passing deployed runs and keeps it while at least 3 of its newest 4 pass and the
  newest passes.
- **WordPress 7.1.4**, with its bundled themes, a database baked by its own installer and a
  registry of pinned plugins. WordPress has no corpus run yet; Classic Editor is the one plugin
  proven, locally. See [WordPress](docs/architecture/wordpress.md).

---

## 🚀 Getting Started

You need [Bun](https://bun.sh/), Node 24+ (a few scripts use `node:sqlite`, which Bun does not
ship), and a Cloudflare account with Durable Objects enabled, which the free plan includes.

```bash
git clone https://github.com/drupflare/worker.git
cd worker
bun install
bun run hydrate
bun run dev
```

`assets/` and `.interp/` are generated and gitignored, so `bun run hydrate` lands them on a clean
clone. Open `http://localhost:8787/`: the first visit starts the site, answering 503 with a
self-refreshing page while the packed database replays.

To run WordPress instead, fetch its pinned tree, pack it and start the WordPress dev server:

```bash
bun run fetch:wordpress
bun run assets:wordpress
bun run dev:wordpress
```

A new site is unclaimed until `POST /firstrun` mints the administrator password and the owner
token, each shown once:

```bash
curl -X POST "localhost:8787/firstrun" \
  -H 'content-type: application/json' \
  -d '{"siteName":"My Site","adminMail":"you@example.com"}'
```

[Getting Started](docs/getting-started/index.md) covers first boot, claiming, logging in, deploying and
updating a worker, and moving an existing site in with [`drangler`](https://github.com/drupflare/drangler).

Two deploy configs ship. `wrangler.jsonc` is the open-source one: every binding in it is created on
the first deploy, so the button needs no account setup. `wrangler.managed.jsonc` is the same file plus
the R2 and `send_email` bindings, which need account state a button cannot create, and it is what a
managed deployment uses. [Configuration](docs/configuration/index.md#bindings) has the table.

---

## 📊 Impact

The saving is a total: it compares a deployment's whole year of energy, idle included, with
Drupflare's whole year for the same site. It makes no claim about the efficiency of one view,
because most of a conventional deployment's energy is idle power that does not depend on views.

Against a production deployment of three regions, each with a high-availability web pair and
database pair sized at 15% utilisation, one Drupflare site at 1,000,000 views a month draws 18.3 Wh a
year where the baseline draws 224 kWh, a total saving of 99.99%. The smallest conventional
deployment, one small VPS, still saves 99.80% at that traffic and 94.24% at 30 million views a
month. Per request the two runtimes are at parity, so the saving comes from idle nodes and not from
PHP running faster.

These figures are for Drupal; no WordPress energy figure has been read. Every figure is derived and modelled, because no source sizes a production node. [Impact](docs/impact/index.md)
labels each one; [Energy](docs/impact/energy/index.md), [Economics](docs/impact/economics/index.md) and
[Carbon](docs/impact/carbon.md) hold the detail.

---

## 📚 Documentation

### Start

| page                                                        | what it covers                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Getting Started](docs/getting-started/index.md)            | first boot, claiming a site, deploying, and moving an existing site in  |
| [Architecture](docs/architecture/index.md)                  | how a request is answered, static assets, and self-repair               |
| [WordPress](docs/architecture/wordpress.md)                 | what runs, how it differs from Drupal, and every figure read so far     |
| [Free vs Paid](docs/impact/economics/free-vs-paid/index.md) | what each Cloudflare plan allows a site, and which limit binds first    |
| [VPS Comparison](docs/impact/economics/vps-comparison.md)   | latency, throughput and cost against nginx and PHP-FPM on the same tree |
| [Limitations](docs/architecture/limitations.md)             | what does not run, what runs differently, and the limit behind each     |

### Operate

| page                                                           | what it covers                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| [Administration](docs/operating/administration.md)             | the surfaces an owner operates a site from                        |
| [Configuration](docs/configuration/index.md)                   | every variable and binding, and the page each one lives on        |
| [Replica Lanes](docs/operating/replica-lanes.md)               | read replicas: what a lane buys, how it scales, how it is built   |
| [Git Remotes](docs/operating/git-remotes.md)                   | delivering modules and themes from a git host                     |
| [Modules](docs/architecture/modules.md)                        | contributed modules, revisions, and which have run on a real site |
| [Recovery](docs/operating/recovery.md)                         | point-in-time recovery, export, restore                           |
| [External Database](docs/operating/external-database/index.md) | Hyperdrive and external databases                                 |

### Measure

| page                                                            | what it covers                                                    |
| --------------------------------------------------------------- | ----------------------------------------------------------------- |
| [Impact](docs/impact/index.md)                                  | the labels, limits and references behind every figure             |
| [Energy](docs/impact/energy/index.md)                           | the saving against conventional hosting and the per-request model |
| [Energy Per View](docs/impact/energy/views.md)                  | one view, the traffic mix, visitor devices and Spool              |
| [Fleet Energy](docs/impact/energy/fleet.md)                     | many sites at once and institutional workloads                    |
| [Economics](docs/impact/economics/index.md)                     | what each host costs at each traffic level                        |
| [Carbon](docs/impact/carbon.md)                                 | carbon, water and embodied carbon                                 |
| [Measurement Classes](docs/architecture/measurement-classes.md) | which instrument may produce which class of number                |

### Reference

| page                                                                       | what it covers                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [Security](docs/security/index.md)                                         | what the architecture removes and what it leaves              |
| [Security Controls](docs/security/controls/index.md)                       | the controls in place today                                   |
| [Security Incidents](docs/security/incidents.md)                           | the CVE and incident map, PHP2Shell, planned work             |
| [Government](docs/audiences/government.md)                                 | what a US federal site owner owns and what the host owns      |
| [Compatibility](docs/architecture/compatibility.md)                        | per-codebase results for the 30 Drupal codebases              |
| [WordPress Packages](docs/configuration/operations/wordpress-packages.md)  | plugins and themes: install, update, roll back, archive rules |
| [Building From Source](docs/getting-started/building-from-source/index.md) | the payload and source routes, and upgrading Drupal core      |
| [Repository Layout](docs/getting-started/repository-layout/index.md)       | every path outside `src/` and how it arrives on a clean clone |
| [Database](docs/architecture/database.md)                                  | how `assets/drupal/site.sqlite` is built                      |
| [PHP Update Delivery](docs/operating/php-update-delivery/index.md)         | how a new PHP interpreter reaches this repository             |
| [Testing](docs/getting-started/testing.md)                                 | the test lanes and how to add a test                          |

[`TECHNICAL_REPORT.md`](TECHNICAL_REPORT.md) is the engineering record: every measurement, the
instrument behind it, and why each conclusion changed. It states the rule the project runs on: an
absolute CPU figure comes only from `cpuTime` on a deployed worker, because in-PHP `microtime()` is
frozen between I/O on the edge, so a duration taken by subtracting two of its readings is 0. The
report was written by Claude (Anthropic) while doing the work. Where a number is a local ratio and
not an edge absolute, it says so.

---

## 🤝 Contributing

```sh
bun install
bun run typecheck
bun run test # the workers and node lanes
bunx prettier --check .

bun run test:e2e # excluded from the gate; needs a running server
```

Run `bun run assets:driver` after any change in `../drupflare`, `../rom` or `../stream-http`.
Composer never runs on the edge, so `assets/driver.json` is the copy that actually executes, and
`tests/node/pack/driver-pack.spec.ts` is what catches it going stale. The PHP suites live in those repos
and are the authority on their own module.

## 📄 License

See [LICENSE](LICENSE).
