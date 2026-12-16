/**
 * The specs that need a BUILD ARTIFACT: the interpreter, the pack, the migration chunks, or the
 * browser-fetchable core tree.
 *
 * Measured from CI rather than guessed, and the list only ever grows by being MEASURED. Two errors
 * put a file here: the interpreter stub's "no PHP interpreter in this lane", and
 * `per-file pack not reachable: core.pf.json 404` / `dump contains no statements` once the
 * interpreter is restored but the pack is not. The pack is the wider and the binding case, because
 * it is the artifact a clean checkout cannot obtain at all.
 *
 * **No count in this sentence, deliberately.** It has said 15 while the list held 17 and 19, and
 * CLAUDE.md records that drift twice over. The skip message below reads `ARTIFACT_SPECS.length`, so
 * the lane reports the real number every run.
 *
 * A new spec that needs an artifact and is not listed here fails with one of those named errors,
 * which is the intended way to find out -- an exclusion list that silently grew would be worse.
 */
export const ARTIFACT_SPECS = [
	'tests/integration/ops/admin-config.spec.ts',
	// twenty joined on 2026-08-28, found by hiding assets/drupal-pf/core.pf.json locally and
	// running the gate -- the same state a clean checkout is in. Master had been red since
	// 2026-08-22 because each of these reaches a real render and nothing listed them
	'tests/integration/forms/anonymous-register.spec.ts',
	'tests/integration/rows/autoincrement.spec.ts',
	'tests/integration/rows/cache-bin-rowid.spec.ts',
	'tests/integration/ops/capability-contract.spec.ts',
	'tests/integration/module/contrib-generic.spec.ts',
	'tests/integration/module/contrib-verify.spec.ts',
	'tests/integration/health/cron-wire.spec.ts',
	'tests/integration/shims/crossings.spec.ts',
	'tests/integration/crud-journey.spec.ts',
	'tests/integration/forms/csrf.spec.ts',
	// the ROUTE token rather than the form token; it signs in twice and renders a real admin page
	'tests/integration/forms/route-token.spec.ts',
	'tests/integration/rows/degrade-serve.spec.ts',
	'tests/integration/boot/golden.spec.ts',
	'tests/integration/wordpress/boot.spec.ts',
	'tests/integration/wordpress/tags.spec.ts',
	'tests/integration/wordpress/shims.spec.ts',
	'tests/integration/wordpress/platform.spec.ts',
	'tests/integration/wordpress/packages.spec.ts',
	'tests/integration/wordpress/rows-per-fill.spec.ts',
	'tests/integration/deployment/env.spec.ts',
	'tests/integration/replica/effect-census.spec.ts',
	'tests/integration/module/enable-memory.spec.ts',
	'tests/integration/fill/bins.spec.ts',
	// the populated-site instruments: a real render per filled page, a real install per module,
	// and a heap image needs a booted interpreter
	'tests/integration/fill/fills-per-save.spec.ts',
	'tests/integration/module/converge.spec.ts',
	'tests/integration/rows/qa-session-rows.spec.ts',
	'tests/integration/owner/firstrun.spec.ts',
	'tests/integration/shell/fragment-index.spec.ts',
	'tests/integration/owner/git-remotes.spec.ts',
	'tests/integration/shims/guzzle-handler.spec.ts',
	'tests/integration/heap/growth.spec.ts',
	'tests/integration/heap/image-storage.spec.ts',
	'tests/integration/shims/host-bridges.spec.ts',
	'tests/integration/image/toolkit.spec.ts',
	'tests/integration/shims/sodium-standin.spec.ts',
	// boots a kernel from the pack to drive the patched batch.inc and the module's stand-in classes
	'tests/integration/shims/standins.spec.ts',
	// boots a kernel from the pack to check the `\Redis` alias and a key's life in key_value_expire
	'tests/integration/shims/redis-standin.spec.ts',
	// boots a kernel from the pack to check that request headers reach $_SERVER and do not outlive it
	'tests/integration/serve/forwarded-headers.spec.ts',
	// eight joined on 2026-09-08, found the same way: hide `assets/drupal-pf/core.pf.json` and run
	// the gate. All eight reach the interpreter and several a real render. The park four and
	// `mb-native` had landed EARLIER the same day without this reproduction being run, which is the
	// six-days-red shape CLAUDE.md records -- every dev machine has the pack, so nothing local says so
	'tests/integration/image/metadata.spec.ts',
	'tests/integration/heap/restore-autoload.spec.ts',
	'tests/integration/shims/inherited-extensions.spec.ts',
	'tests/integration/shims/mb-native.spec.ts',
	'tests/integration/module/modify-upload.spec.ts',
	'tests/integration/shims/mysql-bridge.spec.ts',
	'tests/integration/park/dispatch.spec.ts',
	// the create-node POST half needs a provisioned site from the pack
	'tests/integration/park/double-run.spec.ts',
	'tests/integration/park/interpreter.spec.ts',
	'tests/integration/park/oidc.spec.ts',
	// drives two real renders to prove the tally moves with them and only with them
	'tests/integration/park/totals.spec.ts',
	'tests/integration/rows/seed-cache-cost.spec.ts',
	'tests/integration/forms/session-gc.spec.ts',
	// both read the pack's index before they decide to skip for the rig
	'tests/integration/strata/f3.spec.ts',
	'tests/integration/strata/r2.spec.ts',
	'tests/integration/interpreter/recycle.spec.ts',
	'tests/integration/render/lazy-fs-budget.spec.ts',
	'tests/integration/heap/linear-memory.spec.ts',
	'tests/integration/shims/loaded-extensions.spec.ts',
	'tests/integration/interpreter/long64-abi.spec.ts',
	'tests/integration/mail/drupal.spec.ts',
	'tests/integration/module/behaviour.spec.ts',
	'tests/integration/module/enable.spec.ts',
	'tests/integration/forms/multipart-submit.spec.ts',
	// real Drupal over a file held only in R2; found by CI, which runs it where no pack exists
	'tests/integration/strata/offloaded-file-reads.spec.ts',
	'tests/integration/interpreter/opcache-ab.spec.ts',
	'tests/integration/ops/surface.spec.ts',
	'tests/integration/boot/cold-pack.spec.ts',
	'tests/integration/pack/consistency.spec.ts',
	'tests/integration/render/page-content-key.spec.ts',
	'tests/integration/interpreter/allocator.spec.ts',
	'tests/integration/interpreter/clock.spec.ts',
	// the reconciliation acceptance test boots a kernel and writes config through Drupal's own
	// factory, so it needs the pack the same way every render above does
	'tests/integration/pack/reconcile-converge.spec.ts',
	// the sweep enumerates `router` and the entity tables, which arrive with the pack
	'tests/integration/health/sweep-wire.spec.ts',
	// the cold-encounter counter is read around a real interpreter entry
	'tests/integration/boot/cold-encounter-wire.spec.ts',
	// wholly gated on DRUPFLARE_MEASURE until each grew an ungated gate-sized counterpart, which
	// renders for real
	'tests/integration/serve/authenticated-throughput.spec.ts',
	'tests/integration/plan/amortisation.spec.ts',
	'tests/integration/plan/coverage.spec.ts',
	'tests/integration/render/floor-ladder.spec.ts',
	// and this one imports `scripts/bench/pw/plan-replay.php?raw`, which is UNTRACKED rather than
	// gitignored, so a clean checkout could not COLLECT it either -- the same shape as
	// `render/buckets.spec.ts` above and equally invisible while the gate never ran the file
	'tests/integration/render/plan-arms.spec.ts',
	// imports `assets/probe/pw-probe.php?raw`, which is gitignored, so a clean checkout cannot
	// COLLECT it even though the spec itself is gated on DRUPFLARE_MEASURE and never runs
	'tests/integration/render/buckets.spec.ts',
	'tests/integration/render/origin.spec.ts',
	'tests/integration/rows/per-fill-audit.spec.ts',
	'tests/integration/serve/chain.spec.ts',
	'tests/integration/serve/invalidation.spec.ts',
	'tests/integration/serve/lanes.spec.ts',
	'tests/integration/serve/migration.spec.ts',
	'tests/integration/serve/restore.spec.ts',
	'tests/integration/shell/seed.spec.ts',
	'tests/integration/replica/invariant.spec.ts',
	'tests/integration/shell/verify-cost.spec.ts',
	'tests/integration/shell/verify.spec.ts',
	'tests/integration/shell/assembly.spec.ts',
	'tests/integration/heap/snapshot-dedup.spec.ts',
	'tests/integration/heap/snapshot-delta.spec.ts',
	'tests/integration/write/speculative-replay.spec.ts',
	'tests/integration/render/statement-census.spec.ts',
	'tests/integration/forms/static-sweep.spec.ts',
	'tests/integration/forms/submission-wall.spec.ts',
	'tests/integration/rows/without-rowid.spec.ts',
	'tests/integration/serve/workload-matrix.spec.ts',
	'tests/integration/write/amplification.spec.ts',
	// thirteen joined on 2026-09-07 the same way the twenty above did: hide
	// `assets/drupal-pf/core.pf.json` locally and run the gate. Every one reaches a real render --
	// a replica copies a rendered site, a heap image needs a booted interpreter, an advisory needs
	// cron to have run -- and none of them was listed, so a clean checkout was red on all of them
	'tests/integration/health/advisory-detect.spec.ts',
	'tests/integration/replica/generation-fence.spec.ts',
	'tests/integration/heap/image-producer.spec.ts',
	'tests/integration/heap/image-site-keyed.spec.ts',
	'tests/integration/replica/catchup.spec.ts',
	'tests/integration/replica/handoff.spec.ts',
	'tests/integration/replica/provision.spec.ts',
	'tests/integration/replica/readmit.spec.ts',
	'tests/integration/replica/restore.spec.ts',
	'tests/integration/replica/replication-emit.spec.ts',
	'tests/integration/pack/shared-base-share.spec.ts',
	'tests/integration/replica/state-inventory.spec.ts',
	'tests/integration/fill/warm-alarm-cost.spec.ts',
	'tests/unit/runtime/assets-ignore.spec.ts',
	// NINE JOINED 2026-09-12, found by the reproduction this file's own docblock prescribes: hide
	// `assets/drupal-pf/core.pf.json` and run the gate. Master had been red on all nine since the
	// pack-dependent set last moved, and no local run could see it because every dev machine has the
	// pack. Seven fail with `per-file pack not reachable: core.pf.json 404` from a real render; the
	// two node ones read the pack's manifest directly through `packVersionsHash()`.
	'tests/integration/kv/lever-behaviour.spec.ts',
	'tests/integration/replica/failover.spec.ts',
	'tests/integration/replica/fence.spec.ts',
	'tests/integration/serve/decision.spec.ts',
	'tests/integration/serve/edge.spec.ts',
	'tests/integration/serve/provision.spec.ts',
	'tests/integration/interpreter/unicode-runtime.spec.ts',
	'tests/node/release/build-from-source.spec.ts',
	'tests/node/pack/container-cid.spec.ts',
	// six joined 2026-09-26, each written since the last green push and each reaching a real render;
	// CI's clean checkout failed all six with the same 404, and hiding core.pf.json reproduced it
	'tests/integration/image/derivatives.spec.ts',
	'tests/integration/interpreter/lifecycle.spec.ts',
	'tests/integration/render/member-for.spec.ts',
	'tests/integration/render/memory-cache-bin.spec.ts',
	'tests/integration/module/census.spec.ts',
	'tests/integration/owner/tiers.spec.ts',
	'tests/integration/ops/status-page.spec.ts',
	// a bake and a restore both boot a real kernel from the pack
	'tests/integration/heap/boot-image.spec.ts'
];

/** the paged arm's glue, built only where a folio checkout is present */
const ELASTIC_GLUE = '.interp/php8.5-worker.elastic.mjs';

/**
 * Specs that import an artifact of their own at COLLECTION time, and the file that has to exist.
 *
 * A DIFFERENT BOUNDARY FROM {@link ARTIFACT_SPECS}, and the difference is what `DRUPFLARE_LIST_ALL=1`
 * may override. That flag says "count the repository rather than this machine", so it correctly
 * ignores the pack boundary above -- a listing only imports, and an artifact spec fails at RUN time.
 * These fail at COLLECTION: a top-level `import ...?raw` of an absent file throws before any gate is
 * reached, so `describe.skipIf` cannot help and the flag must not override it. Forcing the override
 * onto both made `vitest list` throw on exactly the lane that sets the flag.
 *
 * Lives here rather than in `vitest.config.ts` because `tests/node/metrics.spec.ts` asserts the
 * contract and cannot import a const the config keeps private.
 */
export const PROBE_IMPORTS: Record<string, string> = {
	'tests/integration/render/buckets.spec.ts': 'assets/probe/pw-probe.php',
	'tests/integration/render/plan-arms.spec.ts': 'scripts/bench/pw/plan-replay.php',
	'tests/integration/paged/boot-session.spec.ts': ELASTIC_GLUE,
	'tests/integration/paged/continuation.spec.ts': ELASTIC_GLUE,
	'tests/integration/paged/rebuild-step.spec.ts': ELASTIC_GLUE,
	'tests/integration/paged/serve.spec.ts': ELASTIC_GLUE,
	'tests/integration/paged/slice-concurrency.spec.ts': ELASTIC_GLUE,
	'tests/integration/paged/slice-retry.spec.ts': ELASTIC_GLUE
};
