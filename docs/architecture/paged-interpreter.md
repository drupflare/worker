# Keel

Keel is the memory mechanism for work that needs more memory than one isolate holds. It is a set of parts that share one idea: the interpreter's memory is bounded by a size the worker chooses, and what does not fit goes to the object's SQLite instead of resetting the isolate. The parts are on by default and `KEEL=0` turns them off. The default build ships one interpreter that runs both unpaged and paged: the unified module, 20,287,630 bytes (`config/unified.lock.json`), which replaces the 14,046,752-byte tuned module and adds 6.2 MB. A second paged interpreter would have added 17.41 MiB (`config/elastic.lock.json`), which the project owner does not accept. No shipped config bundles that older separate module.

Labels: measured (instrument named), derived (arithmetic from measured numbers), unknown. Local figures come from `wrangler dev`-class workerd on a laptop or on paisley-park, not from the platform. Deployed figures say so.

## The parts

| part                                                  | what it does                                                                                                                                              | state                                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Paged lane                                            | A second build of the interpreter whose linear memory is larger than the memory it holds. A miss brings a 64 KiB page in from a store.                    | Built and committed. On by default under Keel (`ELASTIC_TRIGGER=refusal`).                           |
| Page stores                                           | Evicted pages go to the isolate (`derived`), to a pool then SQLite rows (`tiered`), or to packed rows of eight pages with one column per page (`packed`). | Built and committed.                                                                                 |
| Cuts                                                  | A paged step is cut across invocations by the continuation layer and finishes on the arm it began on.                                                     | Built and measured locally.                                                                          |
| Serve-path re-run                                     | An inline serve render the governor refuses runs again on the paged lane.                                                                                 | On by default under Keel (`ELASTIC_TRIGGER=refusal`). Not exercised against a real governor refusal. |
| Arena                                                 | One interpreter memory per isolate, owned by one object, grown on demand to `ARENA_MIB`, with a watermark that records the crossing.                      | Built behind `ARENA_MIB`. No park is armed.                                                          |
| Weight planner                                        | Learns a route class's logical peak and sizes the next isolate's arena from it.                                                                           | On by default under Keel. `ARENA_PLANNER=0` turns it off.                                            |
| Stream cut                                            | A paged cut writes its pages to the object's SQLite one 64 KiB page at a time, under an authenticated root, instead of one whole image.                   | On by default under Keel (`KEEL_CUT=stream`). `KEEL=0` turns it off.                                 |
| Frame planner                                         | Sets the frame count from a memory limit model.                                                                                                           | Built behind `KEEL_FRAMES_MODEL`. Off by default.                                                    |
| Prewarm                                               | Runs five short PHP triggers on a small paged guest before the first paged chain in an isolate.                                                           | Built behind `KEEL_PREWARM=1`. Off by default.                                                       |
| Hybrid pass, escalation in flight, journal, lean heap | The design's other parts.                                                                                                                                 | Not built.                                                                                           |

The design that names these parts lives in `.remember/keel/KEEL.md`. This page records what the worker holds and what it measured.

## The paged lane

Folio's call-shaped pass rewrites every load and store of the tuned interpreter that is not stack-relative through a page table. A miss calls a host import that brings a page in from a store, evicting another. The pass needs no PHP rebuild: `scripts/build/elastic-call.ts` runs it over `.interp/php8.5.tuned.wasm` and writes `.interp/php8.5.elastic-call.wasm` (18,607,966 bytes, all 4,876 exports of the source kept), its layout and a glue patched to read a logical heap. Three builds produced the same bytes. `config/elastic.lock.json` pins the source, the pass and the output, and the build fails when it does not reproduce them.

The pass is not published. It lives in a Folio checkout (`FOLIO_SRC`, or `../../js/folio`), so a clean clone skips the build, and only the paged integration specs use its output. The pager and the page stores are copies of Folio's research code in `src/elastic/`; the checkpoint calls are the published `@gmitch215/folio/continuation` and `/derived` exports.

Dirty pages are found by a CRC32 on every fill and eviction. Folio built a call-shaped dirty pass that tracks stores in a write table. On stock Drupal's flush and `token` enable (local, n=3, 512 and 384 frames) it was no faster than CRC, and with `verify` on it wrote the same pages. The write table is not wired.

## What it holds

Evicted pages go to a store chosen by `ELASTIC_STORE`:

- `derived` keeps every evicted page in the isolate. It held 0.21 to 0.28 of the logical heap, so it saves little, and the isolate's own estimate does not count it.
- `tiered` (8 MiB) keeps encoded blocks in the isolate up to a pool, then writes one row per page to the object's SQLite. It is the store when `ELASTIC_STORE` is unset and Keel is off.
- `packed` writes address-aligned groups of eight pages per row, one blob column per page, so a fault reads one column. Dirty pages wait in a pool and the group with the most dirty pages is written first. Under Keel the default is `packed:6` (a 6 MiB pool).

Measured on paisley, stock Drupal, n=3, equal to native on body and database: the flush at 512 frames took 11.7 s and wrote 11,764 rows on `packed`, against 18.2 s and 27,710 rows on `tiered`; at 384 frames, 15.7 s and 20,761 rows against 29.2 s and 48,268. Page writes per row reached 2.9 at a 6 MiB pool and 4.7 at 12 MiB, short of eight. A larger pool costs isolate memory one for one.

## How a step runs on it

A cut writes the logical pages that changed since the last cut, with the cursor, in the slice's own transaction. A restore boots a fresh memory and pager, replays descriptors and handles, copies the identity pages and reads every other page from the checkpoint on first touch. A chain finishes on the arm it began on. A paged step leaves no interpreter behind, so the invocation ends after it and the next one boots native.

Measured locally, a `token` enable cut every 3,000,000 polls, n=3: three cuts and a fourth slice that finished, epochs 1, 2 and 3. The cuts wrote 12.1, 1.2 and 6.8 MB and 264, 82 and 454 rows, so each is a delta on the last. The database after the chain equals the unsliced native enable on every digested table in 3 of 3 runs, with a native-against-native control of zero differing keys.

| arm                              | wall ms, n=3     |
| -------------------------------- | ---------------- |
| native, one slice                | 3,002 to 3,405   |
| paged at 768 frames, one slice   | 7,326 to 7,618   |
| paged at 768 frames, four slices | 10,679 to 11,376 |

Wall time here is read from a node-side time server, because the workerd clock does not advance across synchronous PHP. The paged lane's wall against native on stock Drupal is 2.3 to 2.9 times on the front page and 2.7 to 7.7 times on the flush, depending on frames.

## The arena

With `ARENA_MIB` set (64 to 104), an isolate holds one interpreter memory. It starts at `ARENA_INITIAL_MIB` (64 by default) and the governor grows it on demand up to the arena size, which is also its cap. A second `WebAssembly.Memory` is refused while the arena is held. The arena has one owner. A second object in the same isolate does not get it: that object boots as if `ARENA_MIB` were unset, and `/serve-stats` counts the denial in `arenaDenied`. The arena is released when its owner drops its interpreter, and zeroed when it is granted again.

The watermark (`ARENA_WATERMARK_MIB`, default the arena less 10) records the first successful grow past it, with the route class. It arms no park.

Deployed, on the paid account, n=5 per arm with no spread across objects: a memory grown from 64 to 80 MiB reads 82.0 MiB on the platform meter, against 81.5 for one declared at 80, and a memory grown to 96 reads 98.0. Grown memory is counted one for one, and the earlier belief that declaring at size costs more is not supported. A module bundled and never instantiated costs 3.13 MiB whatever its size, and one instantiated with a 64 MiB memory and no work reads about 4.3 MiB above the memory.

## The weight planner

The planner is on by default; `ARENA_PLANNER=0`, or `KEEL=0`, turns it off. A table `cfw_weight` in the object's SQLite records each route class's peak. A row is written only for a new class, a peak that rises 8 MiB or more, or a first escalation, so a repeated peak writes nothing. The next isolate's arena is the stored peak plus 10 MiB, clamped to 64 to 104; a class that escalated gets 104. The choice is made when an isolate starts. A long-lived object never reconsiders it.

A route that refuses on its flat run is written as escalated, and its next request runs paged first. A flat run of a class whose peak is at least 75% of the growth cap, or of an escalated class, writes an in-flight row (`run:` plus the route) and clears it when the run ends. A kill never reaches that point, so a row still present at the next boot marks the class escalated. Ordinary classes write no in-flight row.

## When it runs

`ELASTIC_TRIGGER` decides. Under Keel it defaults to `refusal`, and `KEEL=0` sets it to off. `refusal` runs a stepped step flat first with the growth cap applied, and when the governor refuses it, the step has rolled back whole and is run again on the paged interpreter in the next invocation. An inline serve render the governor refuses is re-run on the paged interpreter in the same invocation; see [The serve path](#the-serve-path). The cap is applied on purpose: the enable route is an owner phase with no cap, so without it nothing is refused and the platform resets the isolate instead. `always` pages every stepped step and exists to measure. Settings are on [Runtime](../configuration/runtime.md#paged-interpreter).

## What it does not cover

Only stepped steps and inline serve renders page, and with `REBUILD_STEPPED=1` the container compile, the owner's cache flush and a claim's module install (when a module is still owed) are stepped (see [The container rebuild](#the-container-rebuild)). The admin form's "Clear all caches" (an inline serve), an export and an import run flat, so a route that needs more memory than the isolate holds and is neither stepped nor served inline is not helped. A chain that began flat cannot move to the pager mid-step. No request moves from the native lane to the paged lane in flight: a refused grow is not a park point, because the allocator raises a PHP fatal before the host can park.

## The container rebuild

The container compile is the peak of every heavy varbase phase: a first boot of a claimed site, a cache flush and a module enable each end in `DrupalKernel::boot()` or `rebuildContainer()` compiling it. With `REBUILD_STEPPED=1`, which Keel sets by default, the compile runs as a stepped job named `cfw_rebuild`, in the same job slot and through the same runner as a module enable, so it takes a first attempt flat under the growth cap, a paged re-run after a refusal, and cuts at the poll budget.

- `/__rebuild?kind=container` (the default) runs one step, `rebuild_container`: a fresh kernel is flagged for rebuild before it boots, so `boot()` compiles and overwrites the stored row and never reads it. A run that does not finish leaves the old row in place.
- `/__rebuild?kind=flush` runs the eleven steps of `drupal_flush_all_caches()` as the update chain already splits them (`UPDB_FLUSH_STEPS`), the `container` step among them. A finished flush bumps the page generation.
- `/__firstrun` starts `claim_install` when the driver module or drupflare is not yet enabled. The step boots the kernel and runs the claim's module install; the install reboots the kernel, which compiles and stores the container. The claim answers 503 while the step runs, and a later `/__firstrun` finishes the claim. The admin password is minted only by the call that finishes the claim, so a held call mints nothing.
- Each call advances the job one invocation and answers 202 with `retry-after` until it ends, as `/__enable` does. `status=1` reads the job and how the last one ended; `abandon=1` removes the job.
- A job that ends refused or failed is abandoned and recorded in `rebuild_last`. The committed steps stay, a rolled-back step leaves nothing, and an automatic container start by a render or an alarm is skipped until `abandon=1` clears the record, so a site that cannot page keeps today's behaviour. A claim does not need `abandon=1`: a failed paged install leaves the site unclaimed, and the next `/__firstrun` stores a new job and clears the record itself. The spec runs that retry in the same isolate, and it ends claimed.

While a job is stored, a request that needs the container answers 503 with `retry-after` and `x-cfw-rebuild: running`, and `/__enable` answers 409. A cached page still answers. Two starts are automatic: a render or an alarm that finds `cache_container` empty stores the job, and the alarm drives it one invocation per firing; `/__firstrun` answers 503 the same way while the module install or the container is owed, and the claim runs once the job ends. Reconciliation's `container-driver-digest` step empties the row when the driver pack moves, which is the usual way a site reaches the first case.

`/__enable`, `/__updb` (a POST) and `/__ops` hold the same way: when the container is missing they store the job and answer the same 503 instead of booting a kernel that compiles it flat. `holdForRebuild()` in `src/do/rebuild.ts` is the one guard, shared with `/__firstrun`. A route that finds the container present boots as before, and an `/__enable` that finds a job stored still answers 409.

What it does not cover: the admin form's "Clear all caches" is still an inline serve, because the host cannot start the flush job on the form's POST. It would start one for any session cookie before Drupal has checked the permission and the form token, so the handoff has to come from the form's own submit handler. A claim that finds another stepped job holding the slot also runs its module install inline.

Measured on stock Drupal in workerd on a Mac (n=1 for the cut counts): the compile cut five times at 1,000,000 polls on the paged interpreter and stored the same row as the native compile, byte for byte. Stock Drupal compiles its container inside the 64 MiB the interpreter boots with, so no cap refuses the compile there, and a cap at the boot size refused the router step of a flush in a direct run but not in a cut chain (65.4 MiB against 64, near the line). The specs inject the refusal at the step that holds the peak on a varbase-sized site. A varbase-sized site refusing the compile itself is a deployed read.

## Forward progress

A cut slice that restores a checkpoint and parks without faulting a page is counted as having run no PHP. That rests on an assumption no run has measured yet (see the faults note in the configuration runtime page). The worker counts those slices per job (`idle` in the job's checkpoint record). Two in a row raise the frames once; the next idle slice ends the job `no-progress`. A row cap (`KEEL_REBUILD_ROWS`) ends a rebuild job that writes too much, also named. Both end the job the same way a lost slice does: the checkpoint rows are pruned, the job is abandoned, and the next request takes the flat or refused path. The rule is in `stallVerdict` (`src/do/slice-budget.ts`). The trigger was a deployed rebuild that restarted about 90 times in 25 minutes with no slice running PHP. The cause is not pinned: a restored pager is clean until PHP dirties a page, and a cut with no new dirty page writes no page bytes (`tests/unit/do/paged-stream.spec.ts`), so the restore path does not explain the commit time on its own.

## The serve path

With `ELASTIC_TRIGGER=refusal`, a render that serves a request and that the governor refuses is run again on the paged interpreter, from the start. The refused run has rolled back and its interpreter is gone, so the re-run begins from the database as it was before the request. It boots without the boot image, because a native heap restore does not fit the paged layout. If the re-run fails, the request gets the original refusal, and the paged session ends: its interpreter, its seam and its scratch spill table are all dropped.

The discard is real only for what the refused run could not have sent out. Where each write lives:

- SQL the render wrote (cached pages, cache bins, `key_value`, `config`, sessions, the watchdog, queue rows): rolled back with the slice transaction. The spec compares the database digest before and after a refused render and expects no difference.
- The growth log row: written after the rollback, on purpose, so the refusal stays on record.
- Outbound calls (HTTP, sockets, mail, file writes, settings writes): not undone by anything. A render that made one is not re-run. The effects ledger decides this, through `effectsSince`.
- In-memory counters: the deferred-fetch count is reset before the re-run. Rows the rolled-back run wrote still count toward `rowsSinceFlush`, so they are billed.
- Interpreter state: dropped with the interpreter. PHP's in-memory filesystem is dropped too, except for the files a continuation carries (see "Files across a resume" below).

A refusal is answered as it was before, with the class in `/serve-stats` under `serveRetry.refused`, when:

- `trigger-off`: the trigger is not `refusal`. Not counted.
- `no-paged-arm`: the bundle has no translated interpreter.
- `no-paged-config`: `ELASTIC_FRAMES` does not parse to a paged configuration.
- `already-paged`: a paged session is already active for the request.
- `not-rolled-back`: the slice transaction did not undo the run's writes (`GROWTH_ROLLBACK=0`, or an exempt phase).
- `effects-some`: an outbound capability ran during the refused run.
- `effects-unknown`: the ledger cannot tell (no base, or the interpreter booted again).

Only a fill with a path is re-run: the inline serve and the owner's targeted fill. An alarm or queue fill is not, because its effects ledger does not start with a request.

A stand-in refusal is one that never happened. A heavy route (`KEEL_HEAVY_ROUTES=1`) and a route-ledger hit both answer with a `GrowthRefused` that has `standIn` set and `rolledBack` true, since nothing ran. A stand-in is counted in `/serve-stats` as `growthStandIns`, apart from `growthRefusals`, which counts real refusals at the grow. Its response reports `x-cfw-effects: none` when no run began in the request. The `/updb` drain takes the heavy path for each unit, so its paged re-runs appear as `rerun-start` with `standIn: true` in the Keel trace, not as serve-path re-runs; the `rerun-render` line says which keys the paged render returned.

The render job slot (`src/do/render-job.ts`) holds one stepped render at a time, owned by the visitor who started it. A second visitor whose request finds another visitor's render job in the slot gets the pending page (503, `retry-after: 2`, `x-cfw-render-job: pending`) and does not drive or end that job. A slot held by any other stepped job still answers the refusal. A job older than five minutes is abandoned by the next request that finds it.

`run()` rolls back a slice on a wasm trap, a refused grow, and an error that sets `abortsSlice`: the spill budget refusal and a translation miss. Those two leave the interpreter's frames half unwound, so the interpreter is dropped too. Any other error a host import throws commits the slice's writes, as an unwrapped run does.

### Two hazards for the watermark park

These are the reason the serve path does not yet park. The watermark would arm the interrupt before the cap is reached, so a render would yield at a poll site and then resume paged. Neither hazard is handled today.

1. `runJsonMaybeParked` (`src/do/outbound.ts`) does not handle the `interrupted` state. `drivePark` returns `interrupted` at a poll and leaves the chain parked, so the caller gets partial output and answers "the park ended interrupted". The next `drivePark` unwinds that chain. No serve render arms the interrupt today, so this path never runs. Arming the interrupt on the serve path before this is handled fails the render.
2. An armed interrupt inside a plain `_run` is not characterised. `runJsonMaybeParked` calls `site.runJson` when the park state is not `installed`, which skips `cfw_park_run`. What a poll does there is unknown and needs a measurement before any watermark is armed on that path.

## The first deployed attempt, and what repeats

The earlier build ended in four deployed runs. Run 1 refused nothing. Run 2 escalated inside the isolate that had just refused and died on memory resets for about 25 requests: the dropped native heap was still charged. That can repeat. The refusal path drops the interpreter and answers, and the paged boot happens in a later invocation, but a later invocation can land in the same isolate. Runs 3 and 4 ended `exceededWallTime` because a translated step ran as one invocation. A cut bounds a slice by polls rather than by wall time, and the paged interpreter spends more wall per poll, so a slice can still overrun. The default poll budget was set for native speed and is untested on the platform at 2.4 to 4.7 times the wall. Routes that were not stepped, such as the first run and the flush, cannot reach the pager through the trigger.

## The unified module under eviction and cuts

The default build runs one module, paged or unpaged (`config/unified.lock.json`, 20,287,630 bytes). The paged arm needs evidence that it keeps interpreter state intact when pages are evicted and when a step is cut and restored. `tests/integration/paged/continuation.spec.ts` carries six cases for it, run through the unified arm. Each builds a few hundred PHP classes and interfaces with `eval`, fills arrays until the pager evicts, then checks `instanceof`, `is_subclass_of`, `class_implements` and a checksum of the arrays. Each result is compared with the same script run unpaged on the same module.

| frames | cuts                                                   | what it isolates                            | result           |
| ------ | ------------------------------------------------------ | ------------------------------------------- | ---------------- |
| 64     | none, one slice                                        | eviction alone (evictions asserted above 0) | equal to unpaged |
| 768    | none, one slice                                        | no eviction                                 | equal to unpaged |
| 768    | every 2,000 polls, at least 3                          | cut and restore alone                       | equal to unpaged |
| 64     | every 2,000 polls                                      | eviction and cuts together                  | equal to unpaged |
| 64     | every 2,000 polls, `KEEL_CUT=stream`                   | the epoch-store cut                         | equal to unpaged |
| 64     | one cut each at 300, 700, 1,100, 1,900 and 2,600 polls | where in the run the cut lands              | equal to unpaged |

The whole spec file passes, 38 cases with 16 skipped (the measurement-only blocks). The control is the same module unpaged, so a fault shared by both arms would not show. The cycle collector is off on a paged slice by design (`gc_disable()` on the first paged slice), so the oracle does not count collected cycles.

Local lane results on the default config, with the planner and heavy routes at their defaults (n=1 each, local workerd):

- Thunder: claim paged-first, 200 after eight 503 holds, 1,382 frames, no refusals, no stream cuts.
- farmOS: claim paged-first, 200 after four holds, 1,213 frames, no refusals, no stream cuts.
- Thunder `update`: units run paged-first through `runUpdbUnit`; `serveRetry` retried 14 to 16 with none failed, 1,428 frames, `memoryOverCap` 0.
- Resume chain, forced slices (`CONTINUATION_POLLS=1000000`): slices 6 to 10 ran with a held checkpoint and restored epochs 5 to 8, so the epoch advances.

A deployed varbase run on the same tree (one throwaway worker, torn down) finished the claim job in about 99 s with 4 cuts, epoch 5 and 935 frames, with no lost slice, refusal or recycle. That install was degraded by a rig fault (the frozen copy had no sibling `drangler`, so the custom upload failed and no module was enabled), so it does not show the full module install.

## Files across a resume

A cut records the working directory, open streams and handles. It also carries the files a slice changed under the writable roots (the site files directory and `/tmp`), the boot files and boot directories it deleted, and the directories it created, in the same record as the epoch (`src/do/continuation-files.ts`), so a stale set never pairs with newer memory. A restore replays them before it loads memory: removals first, deepest directory first, then creations and files. Each file is deflated when that is smaller, and the set is capped at 1,000,000 encoded bytes (half of the 2 MB a Durable Object row value may hold), counting 64 bytes per directory. A varbase first render changed 554,700 bytes of files, over the earlier 512 KiB cap on raw bytes, so every cut of it was refused. A larger set ends a chain that is already cut with the named refusal `fs-carry`, and never drops silently. If the first slice of a step is the one over the cap, nothing is cut yet, so the step runs plain to its end, as it does when a handle cannot be named.

## Varbase

On 2026-12-01, a paid-account smoke used the pinned call arm, 800 frames, the shared arena
(`KEEL_ONE_MEMORY=1`) and the existing checkpoint writer. The first run reached the paged claim
with one lost slice and no committed cut. Before the run was stopped, observability returned four
object invocations marked `exceededWallTime`, two marked `exception`, four isolate-memory reset
messages and four storage-timeout reset messages. This was one run; it does not isolate the cause
of the resets. The worker and its namespaces were removed after the run. The bounded streaming cut
and lane-specific poll budget were not in this deployed build.

The claim, flush and module enables can now reach the paged stepper, but the smoke has not shown
that they complete without resets. Varbase's first render needs about 95 MiB of heap; the serve-path
re-run does not cover the claim's module install.

On 2026-12-09 the local varbase claim (default config, native database prebuilt) still ended
`failed` in four runs, with a different `module-failed` error each time: `canvas`
`StringItemOverride::propertyDefinitions()`, Views `Page::__construct()` handed a `MenuStorage`,
`ConfigEntityStorage::__construct()` called with one argument, and `FieldBlockDeriver::__construct()`
handed a `LayoutBuilderEntityViewDisplayStorage`. The core files involved are byte-identical in the
pack and the native install, and each failed check is true by the class declarations. The paging
stress above does not reproduce it. The run that would separate paging from the install, the same
claim with Keel off or on the tuned module, has not been made.

## What a deployed read must settle

- The platform's memory reading for the paged arm. Locally the compiled module decodes to 20.7 MiB and the pager structures are about 0.5 MiB; whether the platform charges the module, the frames and the pool as measured here is unknown.
- Whether V8's tier-up compile memory, about 65 MiB at its peak on the tuned interpreter locally, is charged by the meter. A deployed series of 17 objects could not say: boot-only objects read 124 and 135 MiB against a 93.7 MiB isolate total, meter rows arrive 6 to 15 minutes late with no minute alignment, and neither alignment rule covered the drive in 8 of 17 objects. A read that holds the object alive and drives at a known second is needed.
- Whether a slice of the default poll budget fits the invocation at the paged rate.
- Whether the `x-elastic-*` headers survive the front worker.
- The spill rows a step writes at the frame count chosen for a real site. Stock Drupal wrote 6,213 to 24,998 per step on `tiered` at 512 and 384 frames, and 11,764 and 20,761 on `packed`.

The derived frame count for varbase's heaviest phase is about 1,390 frames at the middle overhead. That figure comes from stock Drupal and Thunder, not from varbase.

## What is not measured

- The stream cut's write volume and process memory. The local harness checks that a later cut writes fewer bytes than the first. No RSS figure exists for this code, and the platform meter was not read.
- Whether the platform charges compile memory.
- The trigger loop counts. In one native run each trigger took 0.08 to 0.17 s of PHP CPU, against the one second the design assumed. The cost inside the guest needs a deployed read.
- Whether a kv write rolls back with its transaction. A primitive check in the local harness shows that it does. The cut runs in the slice's own transaction, because a run with a checkpoint hook always goes through `runSlice` in `src/do/slice.ts`. The platform has not been read.
- Whether calling `arm()` from inside a pager import works on the platform. One local run parked as expected, and the platform has not run it.
