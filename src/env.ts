import type { SiteEnv as BaseSiteEnv } from '@drupflare/durabledb/do-sqlite';
import type { SendEmailLike } from './ops/mail';

/**
 * The worker's environment: `@drupflare/durabledb`'s generic shape plus the vars only this
 * application reads (heap restore, the R2 mirror drain and prefill).
 */
export interface SiteEnv extends BaseSiteEnv {
	/** the serving Worker version, reported on `/health`; absent under `wrangler dev --local` */
	CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
	/** the lanes an upload's image styles are rendered on; see `src/ops/image/render-lane.ts` */
	RENDER_LANES?: DurableObjectNamespace;
	/** the helper lanes a container compile runs on; see `src/do/container-lane.ts` */
	CONTAINER_LANES?: DurableObjectNamespace;
	/** the per-site identity and generation fence an expiry renewal asks; see `src/do/fence.ts` */
	FENCE?: DurableObjectNamespace;
	/** `1` compiles the container on a helper lane, with the primary's own compile as the fallback */
	CONTAINER_LANE?: string;
	/** the helper lanes a background crawl renders on; see `src/do/prerender-lane.ts` */
	PRERENDER_LANES?: DurableObjectNamespace;
	/** `1` renders the pages a signed-in visitor opens next on a helper lane; off unless set */
	PRERENDER?: string;
	/** `0` stops rendering styles on upload while the binding stays */
	EAGER_DERIVATIVES?: string;
	HEAP_SNAPSHOT?: string;
	HEAP_RESTORE_CHUNKS?: string | number;
	MIRROR_LIMIT?: string | number;
	/**
	 * Linear memory above which the interpreter is dropped at the end of an invocation.
	 * Defaults to 112 MiB; past ~120 MiB it trades the boot it avoids for the reset it prevents.
	 */
	RECYCLE_ABOVE_BYTES?: string | number;
	/** ms a fresh interpreter runs no background PHP (fill, cron); default 60,000, 0 is off */
	FILL_SETTLE_MS?: string | number;
	/** how long background fills stand aside after a visitor's request, in ms; 0 is off */
	VISITOR_QUIET_MS?: string | number;
	/**
	 * Whole-isolate drop threshold: linear memory plus the JS-side mount bytes.
	 * `RECYCLE_ABOVE_BYTES` reads linear memory alone, but the 128 MiB ceiling covers both.
	 */
	ISOLATE_ABOVE_BYTES?: string | number;
	/**
	 * Explicit cap in bytes on the interpreter's linear memory; a grow past it is refused and the
	 * run fails instead of the isolate being reset. Wins over the ledger.
	 */
	GROWTH_CAP_BYTES?: string | number;
	/** the isolate's one memory in MiB, 64 to 104, grown on demand up to that size; unset is off */
	ARENA_MIB?: string | number;
	/** the size the arena starts at in MiB, 64 up to the arena size; default 64 */
	ARENA_INITIAL_MIB?: string | number;
	/** the growth size in MiB that records the crossing for `/serve-stats`; default the arena less 10 */
	ARENA_WATERMARK_MIB?: string | number;
	/** `1` sizes each isolate's arena from the stored peak of its route; needs no `ARENA_MIB` */
	ARENA_PLANNER?: string;
	/** `1` reuses the arena for native and paged interpreters */
	KEEL_ONE_MEMORY?: string;
	/** `1` holds a failed paged claim until the owner abandons it */
	KEEL_NO_FLAT_RETRY?: string;
	/** how long a held request waits for a rebuild job before its 503; tests set 0 */
	REBUILD_HOLD_MS?: string;
	/** `1` reduces the paged lane's initial poll budget */
	KEEL_PAGED_BUDGET?: string;
	/** `stream` cuts a paged guest into the epoch page store one page at a time; unset keeps the old cut */
	KEEL_CUT?: string;
	/** `0` keeps a new streaming chain in the epoch store; unset uses a durabledb capsule space whenever DURABLEDB_FRAGMENT=1 and DURABLEDB_STORE=capsules give the object one */
	KEEL_SPACE?: string;
	/** `0` stores the space's pages whole instead of as deltas against their older copy */
	KEEL_SPACE_DELTA?: string;
	/** `1` asks the capsule space for shadow aliases, so a slot's first rewrite deltas against its partner; needs a durabledb that has the option */
	KEEL_SPACE_SHADOW?: string;
	/** pages an invocation's evictions may write to SQLite before the slice parks; default 512 */
	KEEL_WRITE_BUDGET?: string | number;
	/** `1` runs the tier-up triggers in a small paged memory before the real one is built */
	KEEL_PREWARM?: string;
	/** wall ms after which a slice parks at its next await boundary; default 8000 */
	KEEL_SLICE_WALL_MS?: string | number;
	/** cut slices with no PHP progress before a paged job escalates, then fails; default 2 */
	KEEL_NOPROGRESS_SLICES?: string | number;
	/** rows one rebuild job may write before it ends `row-cap`; default 200000 */
	KEEL_REBUILD_ROWS?: string | number;
	/** rebuild jobs in a row that finish with the container still missing before starts stop; default 3 */
	KEEL_REBUILD_RESTARTS?: string | number;
	/** `1` logs a `keel:` line at each Keel phase with the isolate readings; default off */
	KEEL_TRACE?: string;
	/** `1` marks a serve-path paged rerun in storage and refuses a path whose last rerun was killed; default off */
	KEEL_RERUN_GUARD?: string;
	/** ms a path stays refused after a killed rerun; default 600000 */
	KEEL_RERUN_COOLDOWN_MS?: string | number;
	/** MiB the shared arena grows to before a paged boot, which sets the frame count; default 80 */
	KEEL_PAGED_ARENA_MIB?: string | number;
	/** MiB of the paged address space used directly, only what lies above it is translated; unset is off */
	KEEL_PIN_MIB?: string | number;
	/** `1` turns on every part of the paged path a stock site needs and `0` forces them off; see `keel-switch.ts` */
	KEEL?: string;
	/** MiB of evictions one paged attempt may write before it is stopped; default 128 */
	KEEL_ATTEMPT_MIB?: string | number;
	/** `on` leaves PHP's cycle collector running in the paged lane; default off */
	KEEL_PAGED_GC?: string;
	/** ms the run phase's awaits may take before the slice fails typed; default 30000 */
	KEEL_RUN_DEADLINE_MS?: string | number;
	/** ms the paged boot may take before the slice fails typed; default 12000 */
	KEEL_BOOT_DEADLINE_MS?: string | number;
	/** ms the park probe may take before the slice fails typed; default 5000 */
	KEEL_PROBE_DEADLINE_MS?: string | number;
	/** `1` builds a refused visitor render as a stepped job across requests; default off */
	KEEL_RENDER_JOB?: string;
	/** `1` admits heavy synchronous spans one at a time per isolate; default off */
	KEEL_ADMISSION?: string;
	/** `deflate` stores each paged page deflated (raw if it does not shrink); default off */
	KEEL_CODEC?: string;
	/** MiB of stored page bytes one paged commit may carry; default 56 */
	KEEL_COMMIT_MIB?: string | number;
	/** MiB of stored page forms the paged epoch store pools before spilling to rows, with the codec on; default 6 */
	KEEL_POOL_MIB?: string | number;
	/** the same pool for the attempt after an overrun; default 6 */
	KEEL_OVERRUN_POOL_MIB?: string | number;
	/** the slice (first attempt, after the restore) that holds ballast until the isolate resets; unset is off */
	KEEL_BALLAST_SLICE?: string | number;
	/** the most ballast that slice holds, in MiB; default 80 */
	KEEL_BALLAST_MAX_MIB?: string | number;
	/** `0` commits an overrun's pending writes instead of resetting the object to discard them; default on */
	KEEL_OVERRUN_ABORT?: string;
	KEEL_HEAVY_ROUTES?: string;
	KEEL_HEAVY_PATHS?: string;
	/** ms an admission waiter waits for the slot before it is refused; default 15000 */
	KEEL_ADMISSION_WAIT_MS?: string | number;
	/** names the limit model the frame planner bounds frames by; unset leaves `ELASTIC_FRAMES` alone */
	KEEL_FRAMES_MODEL?: string;
	/** the cap is derived from the ledger and on unless this is `0` */
	GROWTH_GOVERNOR?: string;
	/** a governed run is one transaction that a refused grow rolls back; `0` keeps partial writes */
	GROWTH_ROLLBACK?: string;
	/** `0` stops the front worker repeating a fully rolled-back refusal that left no effect */
	GROWTH_RETRY?: string;
	/** bytes past the computed cap that the repeat may grow; default 8 MiB */
	GROWTH_RETRY_ALLOWANCE_BYTES?: string | number;
	/** the cap the repeat never passes; default 104 MiB */
	GROWTH_RETRY_CEILING_BYTES?: string | number;
	/**
	 * Routes whose request resets the object first and is repeated once by the front worker on the
	 * new isolate. Unset or `abort` covers the performance page's cache flush; a comma list of
	 * `METHOD /path` entries replaces that route; `0` or empty is off
	 */
	FRESH_FIRST_ROUTES?: string;
	/**
	 * A module enable steps one module per slice, answering 202 until the last lands, when the
	 * planner predicts it outruns the budget; `always` forces it and `0` turns it off
	 */
	STEPPED_OPS?: string;
	/** predicted PHP ms per module for the planner; default 12000 */
	STEP_MODULE_COST_MS?: string | number;
	/** PHP time in ms one invocation may spend on steps before it answers 202; default 20000 */
	STEP_BUDGET_MS?: string | number;
	/** the invocation CPU limit in ms; scales the polls one chain of slices may run, never one slice; default 30000, the platform default */
	CPU_LIMIT_MS?: string | number;
	/** the least ms one step is charged against the budget, so an invocation runs one; default 20000 */
	STEP_FLOOR_MS?: string | number;
	/**
	 * A stepped step runs under an armed interrupt and is cut across invocations when it outruns
	 * its poll budget; `0` turns that off
	 */
	CONTINUATION?: string;
	/** polls of PHP one invocation may run on a step before it cuts; default derived from `STEP_BUDGET_MS` */
	CONTINUATION_POLLS?: string | number;
	/** `plain` writes whole pages at a cut, about eleven times the bytes at a third of the CPU; default `derived` */
	CONTINUATION_STORE?: string;
	/** `1` logs a `cont:` line at each phase boundary of a continuation slice; default off */
	CONTINUATION_TRACE?: string;
	/** frames of 64 KiB the paged interpreter keeps resident, 64 or more; Keel sets 800, unset with `KEEL=0` is off */
	ELASTIC_FRAMES?: string | number;
	/** the paged interpreter; only `call` exists, and it is the default */
	ELASTIC_ARM?: string;
	/** `tiered:<MiB>` spills evicted pages to rows past an isolate pool, default `tiered:8`; `packed:<MiB>` writes eight pages to a row, default `packed:6`; `derived` keeps them all in the isolate */
	ELASTIC_STORE?: string;
	/** the logical size in MiB past which a paged guest's grow is refused; default 3072, the most one root row can publish */
	ELASTIC_CAP_MIB?: string | number;
	/** spill rows one paged slice may write; default 50,000 */
	ELASTIC_SPILL_ROWS?: string | number;
	/** `refusal` re-runs a stepped step or an inline serve render the governor refused on the paged interpreter, `always` pages every step; default off */
	ELASTIC_TRIGGER?: string;
	/** `1` compiles a missing container, and runs a cache flush, as a stepped job that can be cut and paged; default off */
	REBUILD_STEPPED?: string;
	/** ms the alarm waits after the last compiled-container drop before it starts a rebuild; default 20,000, 0 is off */
	REBUILD_QUIET_MS?: string | number;
	/** headroom the build holds with the interpreter resident, measured; default 36 MiB */
	GROWTH_HEADROOM_BYTES?: string | number;
	/** bytes held back below the headroom; default 4 MiB */
	GROWTH_MARGIN_BYTES?: string | number;
	PREFILL?: string;
	/** `off` stores module code as delivered; otherwise untyped overrides of typed core methods gain the type */
	ANACHRON_RETURN_TYPES?: string;
	/**
	 * WordPress only: an anonymous, cookie-free page enters the stores unless this is `0`, which
	 * makes them hold nothing for WordPress. On unless `0`; never set in `wrangler.jsonc` or
	 * `KV_OVERRIDABLE`.
	 */
	WORDPRESS_PAGE_CACHE?: string;
	/** fragment assembly for authenticated GETs; on unless `0` */
	SHELL_ASSEMBLY?: string;
	/** the front worker's compiled-plan tier; on unless `0` */
	EDGE_PLAN?: string;
	/** page writes to `PAGE_KV` per UTC day; unset means unlimited */
	KV_WRITES_PER_DAY?: string | number;
	/** the baseline Content-Security-Policy mode; see `cspMode()` */
	CSP_MODE?: string;
	/** `0` turns spool off; see `spoolEnabled()` */
	SPOOL?: string;
	SPOOL_IMAGES?: string;
	SPOOL_VIDEO?: string;
	SPOOL_EMBEDS?: string;
	/** path prefixes spool keeps out of its tier */
	SPOOL_EXCLUDE?: string;
	/** replaying a session's own page from SQL with no PHP; on unless `0` */
	PRIVATE_REPLAY?: string;
	/** streaming the last page chrome while a slow signed-in render runs; on unless `0` */
	PROGRESSIVE?: string;
	/** `off` where the platform forbids `caches.default` (a WfP user Worker); on otherwise */
	CACHE_API?: string;
	/**
	 * Image derivative engine: `tinyimg` (default) or `images`.
	 * `images` needs a zone with transformations and caps at 5,000 a month; only it encodes `avif`.
	 */
	IMAGE_ENGINE?: string;
	/**
	 * The origin public files are served from, when `FILES` has a custom domain.
	 * Empty serves through the Worker; a file not yet mirrored keeps the Worker URL.
	 */
	FILES_PUBLIC_URL?: string;
	/**
	 * `r2` makes the `FILES` and `FILES_PRIVATE` buckets the home of file bytes: a verified put is
	 * followed by eviction from the object after `FILE_EVICT_AFTER_MS`. Unset keeps files in the
	 * object with `FILES` as a `public://` mirror. Needs `FILES` bound.
	 */
	FILE_STORE?: string;
	/** milliseconds a verified file stays in the object after its last write or restore */
	FILE_EVICT_AFTER_MS?: string;
	/**
	 * Replaces a stored page's asset tags with the build's aggregates; off unless `1`.
	 * Needs `bun run build:local -- --cms=drupal` (writes `assets/agg/`, 6.57 MB for 808 libraries).
	 */
	ASSET_AGGREGATES?: string;
	/**
	 * Where release history is fetched from when a site does not use drupal.org.
	 * Only the prefetch reads it; set it together with `update.settings:fetch.url`.
	 */
	UPDATE_FETCH_URL?: string;
	/**
	 * Comma-separated path prefixes never answered from a previous generation.
	 * Added to the built-in deny-list, not replacing it; see `staleAllowed()`.
	 */
	NEVER_STALE?: string;
	/** how long a superseded page may still be answered, in ms; see `agedServeMaxMs()` */
	AGED_SERVE_MAX_MS?: string;
	/**
	 * Makes this object a read-only replica: every mutating host capability is refused.
	 * Off unless `1`; a primary that silently refuses writes is a broken site.
	 */
	REPLICA_READ_ONLY?: string;
	/**
	 * Replica lanes a site has beyond the primary; 0 or unset means one object per site.
	 * Only the router reads it; an object's own role comes from its name.
	 */
	REPLICA_COUNT?: string;
	/**
	 * Whether the Zend park may arm; on unless set to something other than `1`.
	 * Arming routes every render through `cfw_park_run`, even when nothing yields.
	 */
	PARK?: string;
	/**
	 * How long a serving lane may go without pulling the primary's log; the staleness bound.
	 * A stalled lane looks healthy: the fence refuses only callers that state a freshness need.
	 */
	REPLICA_LAG_MS?: string;
	/**
	 * Lets a pool lane execute writes and forward them to the primary instead of refusing them.
	 * Off unless `1`; the read path's safety argument does not cover forwarding.
	 */
	WRITE_FORWARD?: string;
	/**
	 * Takes a heap image per pack generation so a cold boot can restore; off unless `1`.
	 * A restore cost ~648 ms more cpuTime than a boot (1,912 vs 1,264 ms median, deployed free).
	 */
	HEAP_IMAGE?: string;
	/**
	 * Boots from the published image under `assets/bootimage/` when this site equals the bake's
	 * (pack, modules, driver, config rows, settings); any difference boots plain. Off unless `1`.
	 */
	BOOT_IMAGE?: string;
	/** lets this object capture its own boot image; only the local bake rig sets it */
	BOOT_IMAGE_BAKE?: string;
	/** response header rules for the front worker, as a JSON string or array; see `edge/rules` */
	RESPONSE_HEADERS?: string | unknown[];
	/** redirect rules for the front worker, in the same two forms */
	REDIRECTS?: string | unknown[];
	/**
	 * Brings an already-provisioned site up to the pack that ships today; on unless `0`.
	 * The pack delivers only at provisioning, so off means pack fixes never arrive.
	 */
	RECONCILE?: string;
	/**
	 * Reconciliation step ids to leave undone, comma separated, such as `config-orphans`, which
	 * removes config left by extensions that are not enabled. Removing an id lets the step run.
	 */
	RECONCILE_SKIP?: string;
	/** `1` logs memory readings at each boot and invocation end; for diagnosing a reset */
	MEMORY_TRACE?: string;
	/** `1` awaits a storage sync before each reply */
	COMMIT_SYNC?: string;
	/** on unless `0`; releases the filesystem graph of an interpreter dropped for good, not only its memory */
	RELEASE_HOST_GRAPH?: string;
	/** `1` packs stdout and stderr into chunks instead of one push per byte */
	PACKED_OUTPUT?: string;
	/** `1` answers absolute `/drupal/` path lookups from a per-interpreter cache */
	LOOKUP_MEMO?: string;
	/** `1` runs the claim's warm phase one unit per invocation, reported as progress */
	CLAIM_WARM_STEPS?: string;
	/** on unless `0`, and off by default for WordPress on the free plan; keeps the pack in the object's storage, not in the isolate */
	COLD_PACK?: string;
	/** how many 64 KiB chunks of that pack stay in memory; 8 unless set, at most 64 */
	COLD_PACK_CACHE_CHUNKS?: string;
	/** `1` turns on the owner route that allocates memory in 4 MiB steps; for measurement only */
	LADDER_PROBE?: string;
	/** see `sleepBudgetMs()` */
	SLEEP_BUDGET_MS?: string;
	/** the object's own namespace, so a replica lane can reach its primary to pull the log */
	SITE?: DurableObjectNamespace;
	/** how a request moves the fill alarm: `delay` (default), `head` or `end-sync` */
	ALARM_SHAPE?: string;
	/** the floor `delay` keeps ahead of now, 1,000 to 60,000 ms; 5,000 otherwise */
	ALARM_DELAY_MS?: string;
	/** the opcache arm: `file` (shipping), `shm` or `off`; see `src/runtime/opcache.ts` */
	OPCACHE_MODE?: string;
	/** PHP's clock advances with host calls inside a run: `1` on, `frozen` stops it, off otherwise */
	VIRTUAL_CLOCK?: string;
	/** milliseconds of PHP time per host call when `VIRTUAL_CLOCK` is on; see `src/runtime/virtual-clock.ts` */
	VIRTUAL_CLOCK_KAPPA_MS?: string;
	/** how long a LOCK TABLES held across a park lasts before the next statement ends it; 60000 when unset */
	MYSQL_LOCK_LEASE_MS?: string;
	/** argon2id hashing for new and changed passwords, computed on the host; off unless `1` */
	ARGON2?: string;
	DRUPAL_CRON?: string;
	/** WordPress's cron drive; on unless `0` */
	WORDPRESS_CRON?: string;
	CRON_MAX_UNITS?: string | number;
	CRON_MAX_ROWS?: string | number;
	CRON_MAX_MS?: string | number;
	/**
	 * The `scheme://host[:port]` Drupal renders absolute URLs against.
	 * Unset, the object pins the first non-local origin; set it behind a proxy rewriting `Host`.
	 */
	SITE_ORIGIN?: string;
	/**
	 * Where a site's Durable Object is created: one of `wnam enam sam weur eeur apac oc afr me`.
	 * KV-overridable through `settings`; applies at creation only.
	 */
	SITE_LOCATION_HINT?: string;
	/** largest non-file request body the edge forwards, in bytes; default 2 MiB, `0` disables */
	MAX_BODY_BYTES?: string | number;
	/** largest `/restore` dump the edge forwards, in bytes; default 16 MiB, `0` disables */
	MAX_RESTORE_BYTES?: string | number;
	/** largest dump a paged restore accepts, in bytes; default 128 MiB, `0` falls back to it */
	MAX_RESTORE_PAGED_BYTES?: string | number;
	/** largest `multipart/form-data` body the edge forwards, in bytes; default 100 MiB, `0` disables */
	MAX_UPLOAD_BYTES?: string | number;
	/** largest body `PUT /file` forwards, in bytes; default 100 MiB, `0` disables */
	MAX_FILE_PUT_BYTES?: string | number;
	/**
	 * PHP log level mirrored to `console.log`: `off | error | warn | log | info | debug`.
	 * Defaults to `info`; on 8.5 `debug` is mostly deprecation notices with stack traces.
	 */
	PHP_LOG_LEVEL?: string;
	/**
	 * Refuses an outbound fetch to a private, loopback or metadata address; on unless `0`.
	 * PHP names the URL, so any module chooses the destination; `0` is for the e2e rig.
	 */
	OUTBOUND_GUARD?: string;
	/** comma list of `host` or `host:port` LDAP may reach although the guard refuses the address */
	LDAP_ALLOW_HOSTS?: string;
	/** logs every Drupal statement through console.log, which survives an object reset */
	PW_SQL_TRACE?: string;
	/** first statement number to log, so a 256 KB tail budget covers the end of a long run */
	PW_SQL_TRACE_FROM?: string | number;

	/**
	 * A `send_email` binding, the only Cloudflare send that needs no credential.
	 * It reaches verified destination addresses only (200 per account), so it cannot mail visitors.
	 */
	SEND_EMAIL?: SendEmailLike;

	/** `auto | binding | api | smtp | off`; `auto` takes the first configured transport */
	MAIL_TRANSPORT?: string;
	/** the From address for a message that carries none; Drupal's site mail wins when set */
	MAIL_FROM?: string;
	/** whether `alarm()` sends what `cfwMail` queued */
	MAIL_DRAIN_ON_ALARM?: string;
	/** messages one firing may send; capped at 25, because each is one of 50 subrequests */
	MAIL_DRAIN_LIMIT?: string | number;

	/** the account the Cloudflare Email Sending HTTP API posts under */
	CF_EMAIL_ACCOUNT_ID?: string;
	/** an API token with Email Sending: Edit; a secret, never a `vars` entry */
	CF_EMAIL_TOKEN?: string;

	/** submission host for the third-party lane; a Cloudflare relay is refused */
	SMTP_HOST?: string;
	/** 587 for starttls, 465 for implicit TLS; 25 is blocked on Workers and is refused */
	SMTP_PORT?: string | number;
	/** `starttls | implicit | off` */
	SMTP_TLS?: string;
	SMTP_USER?: string;
	SMTP_PASS?: string;
	/** `PLAIN | LOGIN` */
	SMTP_AUTH?: string;

	/**
	 * The Redis endpoint as one URL, `redis://user:pass@host:6379/0` (`rediss://` for TLS).
	 * The endpoint is the operator's; PHP names an operation and never a host.
	 */
	REDIS_URL?: string;
	/** `syslog://collector:514` or `syslogs://collector:6514` for RFC 5425 TLS */
	SYSLOG_URL?: string;
	/** the app name on every record this site ships; defaults to `drupal` */
	SYSLOG_APP_NAME?: string;

	/**
	 * The Workers AI binding; absent on accounts without it, so readers treat it as optional.
	 * A binding, not the HTTP API, which would need the account token readable from a queue row.
	 */
	AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
	/** comma-separated model ids; unset means the short default list */
	AI_MODELS?: string;

	/**
	 * The OIDC client secret. Never add it or the issuer (in `cfw_meta`) to `KV_OVERRIDABLE`:
	 * a KV writer could point logins at their own provider.
	 */
	OIDC_CLIENT_SECRET?: string;
}
