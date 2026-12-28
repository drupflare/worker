/**
 * Which side of the CMS boundary every module and every object route is on.
 *
 * - `host`: knows nothing about Drupal; a second CMS would reuse it as it is.
 * - `cms`: knows only Drupal; a second CMS would replace it wholesale.
 * - `mixed`: host machinery that also knows Drupal's tables, cookies, packages or PHP, and would
 *   have to be split before a second CMS could use it.
 *
 * Classified by reading each module's CODE, not its comments: a docblock that explains a Drupal
 * behaviour does not make a module Drupal-specific. `bun run check:reachability` reports it, and
 * `tests/node/reachability.spec.ts` fails when a `host` module imports a `cms` one, when a module
 * has no side, when an entry names a module or directory that no longer holds one, and when a
 * per-file entry repeats its directory's side. Probes are frozen instruments and
 * are not classified.
 */
export type Side = 'host' | 'cms' | 'mixed';

/**
 * Directories whose every module shares one side, keyed with a trailing slash. The longest
 * matching prefix wins, and a `MODULE_SIDES` entry overrides it for one file.
 */
export const DIRECTORY_SIDES: Readonly<Record<string, Side>> = {
	// Drupal's own TypeScript; the CMS-neutral interpreter shims are under src/site/shims
	'src/drupal/': 'cms',
	'src/elastic/': 'host',
	'src/runtime/': 'host',
	'src/site/shims/': 'host',
	'src/util/': 'host',
	// WordPress's own TypeScript
	'src/wordpress/': 'cms',
	'src/joomla/': 'cms'
};

/** one side per module outside `DIRECTORY_SIDES`, or an override for one module inside it */
export const MODULE_SIDES: Readonly<Record<string, Side>> = {
	'src/db/backend.ts': 'host',
	'src/edgeport-seams.d.ts': 'host',
	// knows which tables are Drupal's disposable caches (cachetags, cache_*)
	'src/db/dump/export.ts': 'mixed',
	'src/db/file-store.ts': 'host',
	'src/db/heap-store.ts': 'host',
	'src/db/dump/import.ts': 'host',
	'src/db/integer-bindings.ts': 'host',
	'src/db/dump/migrate.ts': 'host',
	'src/db/pg-exec.ts': 'host',
	'src/db/dump/restore-parts.ts': 'host',
	'src/db/sql/bind.ts': 'host',
	'src/db/sql/classes.ts': 'host',
	'src/db/sql/ddl.ts': 'host',
	'src/db/sql/exec.ts': 'host',
	'src/db/sql/lexer.ts': 'host',
	'src/db/sql/literal.ts': 'host',
	'src/db/sql/translate.ts': 'host',
	'src/db/sql/types.ts': 'host',
	'src/db/sql/pg/pg-catalog.ts': 'host',
	'src/db/sql/pg/pg-classes.ts': 'host',
	'src/db/sql/pg/pg-constructs.ts': 'host',
	'src/db/sql/pg/pg-ddl.ts': 'host',
	'src/db/sql/pg/pg-placeholders.ts': 'host',
	'src/db/sql/pg/pg-plan-vector.ts': 'host',
	'src/db/sql/pg/pg-run.ts': 'host',
	'src/db/sql/pg/pg-state.ts': 'host',
	'src/db/sql/pg/pg-translate.ts': 'host',
	'src/db/sql/pg/pg-vector.ts': 'host',
	'src/db/wide-integers.ts': 'host',
	// reads the router table's statement count
	'src/db/write/tally.ts': 'mixed',
	// names Drupal's regenerable tables, `sequences` and the node id the re-seed reads
	'src/db/write/mark.ts': 'mixed',
	'src/do/alarm-body.ts': 'mixed',
	'src/do/alarm.ts': 'host',
	'src/do/alarm/autoscale.ts': 'host',
	'src/do/alarm/context.ts': 'host',
	// drives Drupal's own cron
	'src/do/alarm/cron.ts': 'mixed',
	// drains deferred HTTP and mail, whose queues Drupal's fetch and mail handlers fill
	'src/do/alarm/drains.ts': 'mixed',
	'src/do/alarm/fill.ts': 'host',
	// runs the cron GC pass over Drupal's disposable tables
	'src/do/alarm/health.ts': 'mixed',
	'src/do/alarm/image.ts': 'host',
	'src/do/alarm/lane.ts': 'host',
	'src/do/alarm/meters.ts': 'host',
	'src/do/alarm/migrate.ts': 'host',
	'src/do/alarm/mirrors.ts': 'host',
	'src/do/alarm/quarantine.ts': 'host',
	// reads the cron and mail queues to pick the next firing
	'src/do/alarm/rearm.ts': 'mixed',
	'src/do/alarm/reconcile.ts': 'host',
	'src/do/alarm/restore-parts.ts': 'host',
	'src/do/alarm/restore.ts': 'host',
	// carries Drupal's database update chain
	'src/do/alarm/stepped.ts': 'mixed',
	// restores a Drupal heap and resets its cache collectors, settings and State
	'src/do/boot/image.ts': 'mixed',
	'src/do/capabilities.ts': 'mixed',
	'src/do/elastic-diag.ts': 'host',
	'src/do/elastic.ts': 'host',
	'src/do/fetch.ts': 'mixed',
	'src/do/file-offload.ts': 'mixed',
	// its default entry is Drupal's performance page
	'src/do/fresh/first.ts': 'mixed',
	'src/do/fresh/first-log.ts': 'host',
	'src/do/fresh/first-run.ts': 'host',
	'src/do/fill.ts': 'mixed',
	'src/do/fill-queue.ts': 'mixed',
	// reports the shipped Drupal core version
	'src/do/fleet.ts': 'mixed',
	'src/do/git/delivery.ts': 'mixed',
	'src/do/git/remotes.ts': 'mixed',
	'src/do/git/handler.ts': 'mixed',
	'src/do/arena.ts': 'host',
	'src/do/admission.ts': 'host',
	'src/do/deadline.ts': 'host',
	'src/do/container-drop.ts': 'cms',
	'src/do/heavy-routes.ts': 'mixed',
	'src/do/durabledb-switch.ts': 'host',
	'src/do/keel-switch.ts': 'host',
	'src/do/meter-parts.ts': 'host',
	'src/do/retire.ts': 'host',
	'src/do/row-attribution.ts': 'host',
	'src/do/route-gates.ts': 'host',
	'src/do/route-ledger.ts': 'host',
	'src/do/views.ts': 'host',
	// renders a Drupal page as a stepped job
	'src/do/render-job.ts': 'cms',
	'src/do/growth/cap.ts': 'host',
	'src/do/growth/weights.ts': 'host',
	'src/do/growth/log.ts': 'host',
	'src/do/growth/retry.ts': 'host',
	'src/do/growth/frames.ts': 'host',
	'src/do/boot/prewarm.ts': 'host',
	'src/do/boot/restore-mark.ts': 'host',
	'src/do/keel-stats.ts': 'host',
	'src/do/keel-trace.ts': 'host',
	'src/do/paged-image-boot.ts': 'host',
	'src/do/paged-image.ts': 'host',
	'src/do/paged-stream.ts': 'host',
	// reads Drupal's sessions and users tables, its session cookie and its role config tags
	'src/do/private-page.ts': 'mixed',
	'src/do/ballast.ts': 'host',
	'src/do/slice-budget.ts': 'host',
	'src/do/slice-lease.ts': 'host',
	'src/do/slice.ts': 'host',
	'src/do/continuation.ts': 'cms',
	'src/do/continuation-files.ts': 'host',
	'src/do/stepper.ts': 'mixed',
	'src/do/health.ts': 'mixed',
	'src/do/boot/heap-image.ts': 'mixed',
	// passes x-drupal-* headers through and reads cachetags writes
	'src/do/helpers.ts': 'mixed',
	'src/do/hold.ts': 'host',
	'src/do/host.ts': 'host',
	'src/do/identity.ts': 'host',
	'src/do/invalidate.ts': 'mixed',
	'src/do/isolate.ts': 'host',
	'src/do/keys.ts': 'host',
	'src/do/replica/lane.ts': 'mixed',
	'src/do/lazy-mount.ts': 'host',
	// defaults the drupal-sql chunk prefix
	'src/do/levers.ts': 'mixed',
	// matches writes to Drupal's cachetags table
	'src/do/limits.ts': 'mixed',
	'src/do/mail-setup.ts': 'host',
	'src/do/meters.ts': 'host',
	'src/do/install-lock.ts': 'mixed',
	'src/do/migration-state.ts': 'mixed',
	'src/do/modify.ts': 'mixed',
	'src/do/mysql-bridge.ts': 'host',
	'src/do/pg-bridge.ts': 'host',
	'src/do/outbound.ts': 'mixed',
	'src/do/paged-cut.ts': 'host',
	'src/do/module-files.ts': 'mixed',
	'src/do/packages.ts': 'mixed',
	'src/do/pending-tags.ts': 'mixed',
	'src/do/boot/php.ts': 'mixed',
	'src/do/replica/pool.ts': 'mixed',
	'src/do/provision.ts': 'mixed',
	'src/do/purge.ts': 'mixed',
	'src/do/rebuild.ts': 'cms',
	'src/do/reconcile.ts': 'mixed',
	'src/do/recycle.ts': 'mixed',
	'src/do/replica/replication.ts': 'mixed',
	'src/do/retention.ts': 'mixed',
	'src/do/replica/role.ts': 'mixed',
	'src/do/run.ts': 'mixed',
	'src/do/routes/audit.ts': 'host',
	'src/do/routes/cron.ts': 'mixed',
	'src/do/routes/auth.ts': 'mixed',
	// imports src/drupal/
	'src/do/routes/diagnostics.ts': 'mixed',
	'src/do/routes/fill.ts': 'mixed',
	'src/do/routes/heap.ts': 'mixed',
	// the table names the Drupal-only routes
	'src/do/routes/index.ts': 'mixed',
	'src/do/routes/ladder.ts': 'host',
	'src/do/routes/lifecycle.ts': 'mixed',
	'src/do/routes/mail.ts': 'host',
	'src/do/routes/mark.ts': 'host',
	'src/do/routes/offloaded.ts': 'host',
	'src/do/routes/file.ts': 'host',
	'src/do/routes/owner.ts': 'mixed',
	'src/do/routes/packages.ts': 'mixed',
	'src/do/routes/rebuild.ts': 'cms',
	'src/do/routes/rebuild-state.ts': 'cms',
	'src/do/routes/replica.ts': 'mixed',
	'src/do/routes/restore-parts.ts': 'host',
	'src/do/routes/retire.ts': 'host',
	'src/do/routes/serve.ts': 'mixed',
	'src/do/routes/spool.ts': 'host',
	'src/do/routes/wordpress-packages.ts': 'cms',
	'src/do/routes/writes.ts': 'mixed',
	'src/do/secrets.ts': 'mixed',
	'src/do/serve.ts': 'mixed',
	'src/do/shell.ts': 'mixed',
	'src/do/stats.ts': 'mixed',
	'src/do/stepped-jobs.ts': 'mixed',
	// the one dispatch on the CMS value; it imports each CMS's boot
	'src/do/boot/tree.ts': 'mixed',
	'src/do/cpu-limit.ts': 'host',
	// carries Drupal's Set-Cookie lines and x-drupal-* headers
	'src/do/types.ts': 'mixed',
	'src/do/warming.ts': 'mixed',
	// declares DRUPAL_CRON and other Drupal-named vars
	'src/env.ts': 'mixed',
	'src/site/admin.ts': 'mixed',
	'src/site/allowance.ts': 'host',
	'src/site/csp-report.ts': 'host',
	'src/site/decorate.ts': 'host',
	'src/site/deployment.ts': 'host',
	'src/site/edge/cache.ts': 'host',
	'src/site/edge/read.ts': 'host',
	'src/site/edge/store.ts': 'host',
	'src/site/entry.ts': 'host',
	// the public files directory, module asset roots and public:// uris
	'src/site/files.ts': 'mixed',
	'src/site/fill-window.ts': 'host',
	// the PHP fragments Drupal runs and the pages the host serves, packed from
	// src/site/php and html
	'src/site/generated/assets.ts': 'mixed',
	// the ext-sodium inventory and the names its conformance gate passed
	'src/site/generated/gd-manifest.ts': 'host',
	'src/site/generated/sodium-api.ts': 'host',
	'src/site/generated/sodium-manifest.ts': 'host',
	// the mysqli inventory, the names its gate passed and the global surface over the shim
	'src/site/generated/mysqli-api.ts': 'host',
	'src/site/generated/mysqli-manifest.ts': 'host',
	'src/site/generated/mysqli-surface.ts': 'host',
	// the scanner deny list and the core entry point redirects
	'src/site/guards.ts': 'mixed',
	'src/site/hop.ts': 'host',
	// the /enable module install and its fill arming
	'src/site/learn.ts': 'mixed',
	'src/site/memos.ts': 'host',
	// the claim's warm and consistency phases are Drupal's install steps
	'src/site/object-routes.ts': 'mixed',
	'src/site/owner.ts': 'host',
	// reads the session csrf token out of a Drupal render
	'src/site/plan-tier.ts': 'mixed',
	'src/site/recover.ts': 'host',
	'src/site/retire.ts': 'host',
	'src/site/routes.ts': 'host',
	// names Drupal's entry points in the deny headers
	'src/site/screen.ts': 'mixed',
	'src/site/spool.ts': 'host',
	// imports nothing; its never-streamed list names Drupal's routes (user, batch, jsonapi, _format)
	'src/site/progressive.ts': 'mixed',
	'src/site/surfaces.ts': 'host',
	'src/site/target.ts': 'host',
	'src/site/types.ts': 'host',
	'src/ops/anachron-runtime.ts': 'cms',
	'src/ops/legacy-rewrite.ts': 'cms',
	'src/ops/owner/admin-session.ts': 'host',
	// the update module's state row
	'src/ops/advisories.ts': 'cms',
	'src/ops/aggregates.ts': 'host',
	'src/ops/ai.ts': 'host',
	'src/ops/attempt.ts': 'host',
	// Drupal's own cookie names are not sessions
	'src/ops/meters/auth-budget.ts': 'mixed',
	'src/ops/body-limit.ts': 'host',
	'src/ops/host-record.ts': 'host',
	// keys an image on Drupal's `config` rows
	'src/ops/boot-image.ts': 'mixed',
	'src/ops/cache/api.ts': 'host',
	'src/ops/cache/tiers.ts': 'host',
	// probes name drupflare classes and Drupal's stream wrappers
	'src/ops/capability-contract.ts': 'mixed',
	'src/ops/catalog.ts': 'cms',
	'src/ops/owner/cf-oauth.ts': 'host',
	// the claim's warm steps are Drupal's entity, typed-data, plugin and router caches
	'src/ops/warm/claim.ts': 'cms',
	'src/ops/cold/encounter.ts': 'host',
	// serves the Drupal core pack from the object's own storage; refuses any other prefix
	'src/ops/cold/pack.ts': 'mixed',
	'src/ops/container-digest.ts': 'host',
	// the Drupal core version embedded in cache rows
	'src/ops/core-version.ts': 'cms',
	'src/ops/meters/cost-attribution.ts': 'host',
	'src/ops/cron-drive.ts': 'mixed',
	'src/ops/cron.ts': 'mixed',
	'src/ops/crossings.ts': 'host',
	'src/ops/csp.ts': 'host',
	'src/ops/meters/day-meters.ts': 'host',
	// drupal.org feed URLs are allow-listed for deferral
	'src/ops/deferred-post.ts': 'mixed',
	'src/ops/meters/degrade.ts': 'host',
	'src/ops/dormancy.ts': 'cms',
	// names PHP reads from the environment and the $config overlay
	'src/ops/deployment-env.ts': 'mixed',
	// one deployment is one site: the primary and the sites it lists
	'src/ops/deployment-site.ts': 'host',
	// the settings, routes and limits document, built in the front Worker
	'src/ops/discovery.ts': 'host',
	// generated: the Drupal pack's routes and permissions
	'src/ops/driver-digest.ts': 'cms',
	'src/ops/edge/plan.ts': 'host',
	// the rows of Drupal's extension list
	'src/ops/extensions.ts': 'cms',
	// header and redirect rules the front worker applies
	'src/ops/edge/rules.ts': 'host',
	'src/ops/error-probe.ts': 'host',
	'src/ops/extent.ts': 'host',
	'src/ops/fanout.ts': 'host',
	'src/ops/fleet.ts': 'host',
	'src/ops/forwarded-headers.ts': 'host',
	// cachetags is Drupal's table
	'src/ops/fragment-index.ts': 'mixed',
	// generated: the digest and length of the Drupal core pack
	'src/ops/generated/core-pack.ts': 'cms',
	'src/ops/generated/shipped-anachron.ts': 'cms',
	'src/ops/generated/core-return-types.ts': 'cms',
	'src/ops/generated/modules.ts': 'cms',
	'src/ops/git/provider.ts': 'host',
	'src/ops/git/smart.ts': 'host',
	// where a repository lands in the Drupal tree
	'src/ops/git/sync.ts': 'mixed',
	'src/ops/health-tree.ts': 'host',
	'src/ops/hibernation.ts': 'host',
	'src/ops/image/runtime.ts': 'host',
	'src/ops/image/transform.ts': 'host',
	'src/ops/json-reply.ts': 'host',
	// reads drupal core's own repository
	'src/ops/composer/core-patch.ts': 'cms',
	'src/ops/composer/library-root.ts': 'cms',
	'src/ops/composer/lock-install.ts': 'mixed',
	'src/ops/composer/lock-map.ts': 'mixed',
	'src/ops/log-level.ts': 'host',
	// memoizes lookups under the /drupal mount
	'src/ops/lookup-memo.ts': 'mixed',
	'src/ops/mail/onboard.ts': 'host',
	// the CfwMail bridge and Drupal's recipient format
	'src/ops/mail/index.ts': 'mixed',
	'src/ops/heap-integrity.ts': 'host',
	'src/ops/module/bytes.ts': 'host',
	'src/ops/db-console.ts': 'host',
	'src/ops/warm/window.ts': 'host',
	'src/ops/module/headers.ts': 'host',
	'src/ops/module/integrity.ts': 'host',
	'src/ops/module/parts.ts': 'host',
	'src/ops/owner/audit.ts': 'host',
	'src/ops/outbox.ts': 'host',
	'src/ops/module/rev.ts': 'host',
	'src/ops/module/table.ts': 'cms',
	'src/ops/module/tiers.ts': 'cms',
	// Drupal's key_value security state
	'src/ops/mutation-oracle.ts': 'mixed',
	// index names on Drupal's node_field_data
	'src/ops/node-indexes.ts': 'cms',
	'src/ops/oidc.ts': 'host',
	// a cache of compiled Drupal scripts
	'src/ops/opcache-pack.ts': 'cms',
	// install verdicts keyed on the Drupal core version, tiers from the contrib catalog
	'src/ops/oracle.ts': 'mixed',
	'src/ops/outbound-guard.ts': 'host',
	'src/ops/owner/recovery.ts': 'host',
	// drupal/* packages resolve against packages.drupal.org
	'src/ops/composer/package-install.ts': 'mixed',
	'src/ops/composer/packagist.ts': 'mixed',
	// Drupal's compiled container row and its core.extension fingerprint
	'src/ops/packed-container.ts': 'mixed',
	'src/ops/packed-output.ts': 'host',
	// a PHP tokenizer with no CMS in it
	'src/ops/php-tokens.ts': 'host',
	'src/ops/page/memo.ts': 'host',
	'src/ops/page/mirror.ts': 'host',
	'src/ops/page/store.ts': 'host',
	'src/ops/park-drive.ts': 'host',
	'src/ops/park-ldap.ts': 'host',
	'src/ops/park.ts': 'host',
	'src/ops/plan.ts': 'host',
	'src/ops/meters/platform-limits.ts': 'host',
	// drupal.org release-history and announcement feeds
	'src/ops/prefetch.ts': 'cms',
	// the engine is generic and the steps are Drupal's
	'src/ops/proxy-stub.ts': 'cms',
	// the pass is generic and the table is Drupal core's
	'src/ops/return-types.ts': 'cms',
	'src/ops/reconcile.ts': 'mixed',
	'src/ops/run-scope.ts': 'host',
	'src/ops/composer/repositories.ts': 'host',
	// drops the host side of the /drupal mount
	'src/ops/release-host.ts': 'mixed',
	'src/ops/image/render-lane.ts': 'host',
	// where Drupal prints a view dom id and the CSRF token
	'src/ops/render-plan.ts': 'mixed',
	'src/ops/repair.ts': 'host',
	'src/ops/replica/admission.ts': 'host',
	'src/ops/replica/demand.ts': 'host',
	'src/ops/replica/restore.ts': 'host',
	'src/ops/replica/routing.ts': 'host',
	// Drupal's session row id derivation
	'src/ops/replica/policy.ts': 'mixed',
	'src/ops/replica/replication-log.ts': 'host',
	'src/ops/retire.ts': 'host',
	'src/ops/setup-page.ts': 'host',
	'src/ops/shell-assembly.ts': 'host',
	'src/ops/composer/shipped-lock.ts': 'cms',
	'src/ops/site/id.ts': 'host',
	'src/ops/site/origin.ts': 'host',
	'src/ops/spool.ts': 'host',
	// Drupal's hash salt and private key encodings
	'src/ops/site/secrets.ts': 'mixed',
	// Drupal's key_value tables
	'src/ops/replica/state-fingerprint.ts': 'mixed',
	// Drupal's entity and config tables by name
	'src/ops/replica/state-inventory.ts': 'mixed',
	'src/ops/statement-census.ts': 'mixed',
	// the table of each CMS's store rule; it imports WordPress's row
	'src/ops/store-rule.ts': 'mixed',
	'src/ops/strata-config.ts': 'cms',
	'src/ops/supervisor.ts': 'host',
	// node_field_data, users_field_data and the router as sweep sources
	'src/ops/sweep.ts': 'mixed',
	'src/ops/tcp.ts': 'host',
	'src/ops/thermal.ts': 'host',
	'src/ops/meters/thresholds.ts': 'host',
	'src/ops/updb.ts': 'cms',
	'src/ops/warm/page.ts': 'host',
	// parses Drupal's cachetags statements out of a forwarded batch
	'src/ops/replica/write-forwarding.ts': 'mixed',
	'src/site-do.ts': 'mixed',
	'src/site.ts': 'mixed',
	'src/ui/admin/index.ts': 'mixed',
	// drush aliases and the `/__ops` operations are Drupal's
	'src/ui/admin/drush-aliases.ts': 'mixed',
	// each retired page maps to the screen of whichever CMS the site runs
	'src/ui/admin/legacy.ts': 'mixed',
	'src/ui/admin/home.ts': 'host',
	'src/ui/admin/operate.ts': 'host',
	'src/ui/admin/shell.ts': 'host',
	'src/vendor.d.ts': 'host',
	'src/do/compile-lane.ts': 'mixed',
	'src/do/container-lane.ts': 'mixed',
	// publishes from the statements that change a user, which are each CMS's own tables
	'src/do/fence.ts': 'mixed',
	'src/ops/edge/identity-writes.ts': 'mixed',
	'src/ops/edge/keeper.ts': 'host',
	'src/ops/edge/keeper-types.ts': 'host',
	'src/site/kept-plan.ts': 'host',
	'src/ops/prerender/core.ts': 'host',
	'src/ops/prerender/types.ts': 'host',
	'src/do/prerender-copy.ts': 'mixed',
	'src/do/prerender-lane.ts': 'mixed',
	'src/do/prerender-unlogged.ts': 'mixed',
	'src/do/prerender/held.ts': 'mixed',
	'src/do/prerender/one-shot.ts': 'host',
	'src/do/prerender/payload.ts': 'mixed',
	'src/do/prerender/joomla.ts': 'cms',
	'src/do/prerender/wordpress.ts': 'cms'
};

/** every `DO_ROUTE` key in `src/site/routes.ts`, by what its handler does */
export const ROUTE_SIDES: Readonly<Record<string, Side>> = {
	'/heap': 'host',
	'/opcache': 'host',
	'/backend': 'host',
	'/bootphase': 'cms',
	'/ops': 'mixed',
	'/installable': 'cms',
	'/install': 'mixed',
	'/install-lock': 'mixed',
	'/wp-packages': 'cms',
	'/writes': 'host',
	'/replica': 'host',
	'/files': 'host',
	'/enable': 'cms',
	'/rebuild': 'cms',
	'/php': 'host',
	'/probe': 'host',
	'/mb': 'host',
	'/migrate': 'mixed',
	'/driver': 'cms',
	'/drupal': 'cms',
	'/stats': 'host',
	'/sql': 'host',
	'/txnprobe': 'host',
	'/armfill': 'host',
	'/recycle': 'host',
	'/ladder': 'host',
	'/ledger-gc': 'host',
	'/strata-config': 'mixed',
	'/strata-store': 'mixed',
	'/uninstall': 'cms',
	'/theme-default': 'cms',
	'/rotate-token': 'host',
	'/db-console': 'host',
	'/admin-password': 'cms',
	'/extensions': 'cms',
	'/audit': 'host',
	'/keepwarm': 'host',
	'/serve': 'mixed',
	'/setup/cf': 'host',
	'/setup/mail': 'host',
	'/setup/oidc': 'mixed',
	'/oidc': 'mixed',
	'/setup/cf/callback': 'host',
	'/fill': 'mixed',
	'/assemble': 'mixed',
	'/plan': 'mixed',
	'/serve-stats': 'host',
	'/rebuild-state': 'cms',
	'/bump': 'host',
	'/export': 'mixed',
	'/restore': 'mixed',
	'/restore-parts': 'host',
	'/offloaded': 'host',
	'/file': 'host',
	'/pitr': 'host',
	'/writemark': 'host',
	'/writechanges': 'mixed',
	'/queue': 'host',
	'/firstrun': 'cms',
	'/savenode': 'cms',
	'/writeworkload': 'cms',
	'/capability': 'host',
	'/tcp': 'host',
	'/ai': 'host',
	'/git': 'mixed',
	'/githook': 'host',
	'/httpdrain': 'host',
	'/nativefetch': 'host',
	'/invalidate': 'mixed',
	'/health': 'host',
	'/updb': 'cms',
	'/cron': 'mixed',
	'/reconcile': 'mixed',
	'/sweep': 'mixed',
	'/modify': 'mixed',
	'/mirror': 'host'
};
