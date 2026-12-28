# Reproducing The Numbers

The figures on the impact pages come from the machinery archived under `archive/scripts/`: the energy probe, the economic models and the free-plan envelope. Nothing in this repository runs that machinery. Each figure cites the page that quotes it, and the raw output stays under `experiments/`.

The energy probe needs a bare-metal x86 host with readable RAPL counters and a load generator on a different machine. A virtual machine cannot substitute: a Cloudflare Container exposes no energy counter at all, and a mainstream KVM guest exposes a `power` PMU that reads a constant zero, which a tool reports as 0 W. The probe's `--ladder` option is required for a per-request figure. One rate cannot separate the cost of a request from the cost of the package being awake, so the two arms are read at the same request count.

Conventional host prices live in the archived `scripts/economics/hosting/catalog.json`: every plan and rate carries the provider page it was read from and the line quoted from it, and `tests/node/economics/hosting-catalog.spec.ts` fails on one without a source. The economic models took their measured inputs from one file each, with the provenance and the workload they were taken under, because a render cost measured with cold caches and a render cost measured on the invalidation path differ by 35x and are not substitutable.
