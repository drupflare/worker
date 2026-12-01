# The Paged Interpreter

A second build of the PHP interpreter whose linear memory is larger than the memory it holds. It exists for a step that needs more memory than the isolate allows, and it runs only for stepped steps, cut across invocations by the same continuations that cut a flat one. It is off by default, and a worker carries it only when built from `wrangler.paged.jsonc`.

Labels: measured (instrument named), derived (arithmetic from measured numbers), unknown. Local figures come from `wrangler dev`-class workerd on a laptop, not from the platform.

## What it is

Folio's call-shaped pass rewrites every load and store of the tuned interpreter that is not stack-relative through a page table. A miss calls a host import that brings a 64 KiB page in from a store, evicting another. The pass needs no PHP rebuild: `scripts/build/elastic-call.ts` runs it over `.interp/php8.5.tuned.wasm` and writes `.interp/php8.5.elastic-call.wasm` (18,607,966 bytes, all 4,876 exports of the source kept), its layout and a glue patched to read a logical heap. The same three builds produced the same bytes. `config/elastic.lock.json` pins the source, the pass and the output, and the build fails when it does not reproduce them.

The pass is not published. It lives in a Folio checkout (`FOLIO_SRC`, or `../../js/folio`), so a clean clone skips the build and cannot bundle `wrangler.paged.jsonc`. The pager and the page stores are copies of Folio's research code in `src/elastic/`; the checkpoint calls are the published `@gmitch215/folio/continuation` and `/derived` exports.

## What it holds

Evicted pages go to a tiered store: encoded blocks in the isolate up to a pool (8 MiB by default), then rows in the object's SQLite. The store stays at its pool size whatever the heap, at the price of a billed row write per spilled page. `ELASTIC_STORE=derived` keeps every evicted page in the isolate instead; it measured 0.21 to 0.28 of the logical heap and so saves little.

## How a step runs on it

A cut writes the logical pages that changed since the last cut, with the cursor, in the slice's own transaction. A restore boots a fresh memory and pager, replays descriptors and handles, copies the identity pages and reads every other page from the checkpoint on first touch. A chain finishes on the arm it began on. A paged step leaves no interpreter behind, so the invocation ends after it and the next one boots native.

Measured locally, a `token` enable cut every 3,000,000 polls, n=3: three cuts and a fourth slice that finished, epochs 1, 2 and 3. The cuts wrote 12.1, 1.2 and 6.8 MB and 264, 82 and 454 rows, so each is a delta on the last. The database after the chain equals the unsliced native enable on every digested table in 3 of 3 runs, with a native-against-native control of zero differing keys.

| arm                              | wall ms, n=3     |
| -------------------------------- | ---------------- |
| native, one slice                | 3,002 to 3,405   |
| paged at 768 frames, one slice   | 7,326 to 7,618   |
| paged at 768 frames, four slices | 10,679 to 11,376 |

Wall time here is read from a node-side time server, because the workerd clock does not advance across synchronous PHP.

## When it runs

`ELASTIC_TRIGGER` decides, and it defaults to off. `refusal` runs a stepped step flat first with the growth cap applied, and when the governor refuses it, the step has rolled back whole and is run again on the paged interpreter in the next invocation. The cap is applied on purpose: the enable route is an owner phase with no cap, so without it nothing is refused and the platform resets the isolate instead. `always` pages every stepped step and exists to measure. Settings are on [Runtime](../configuration/runtime.md#paged-interpreter).

## What it does not cover

Only stepped steps page. A first run, a cache flush, an export and an import run flat, so a route that needs more memory than the isolate holds and is not stepped is not helped. A chain that began flat cannot move to the pager mid-step.

## The first deployed attempt, and what repeats

The earlier build ended in four deployed runs. Run 1 refused nothing. Run 2 escalated inside the isolate that had just refused and died on memory resets for about 25 requests: the dropped native heap was still charged. That can repeat. The refusal path drops the interpreter and answers, and the paged boot happens in a later invocation, but a later invocation can land in the same isolate. Runs 3 and 4 ended `exceededWallTime` because a translated step ran as one invocation. A cut bounds a slice by polls rather than by wall time, and the paged interpreter spends more wall per poll, so a slice can still overrun. The default poll budget was set for native speed and is untested on the platform at 2.4 to 4.7 times the wall. Routes that were not stepped, such as the first run and the flush, cannot reach the pager through the trigger.

## What a deployed read must settle

- The platform's memory reading for the paged arm. Locally the compiled module decodes to 20.7 MiB and the pager structures are about 0.5 MiB; whether the platform charges the module, the frames and the pool as measured here is unknown.
- Whether importing the module compiles it at startup, which is why the default bundle does not import it.
- The spill rows a step writes at the frame count chosen for a real site. Stock Drupal wrote 6,213 to 24,998 per step at 512 and 384 frames.
- Whether a slice of the default poll budget fits the invocation at the paged rate.
- Whether the `x-elastic-*` headers survive the front worker.

The derived frame count for varbase's heaviest phase is about 1,390 frames at the middle overhead. That figure comes from stock Drupal and Thunder, not from varbase.
