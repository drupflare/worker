import { CSP_REPORT_PATH } from '../ops/csp';
import { IMAGE_ROUTE_PREFIX } from '../ops/image/runtime';
import { RECOVER_PATH } from '../ops/owner/recovery';
import { isSpoolPath } from '../ops/spool';
import { LEGACY_PATHS, LOGIN_PATH, LOGOUT_PATH, SURFACE_PREFIX } from '../ui/admin';

/**
 * Routes reachable without diagnostics and without a credential.
 *
 * `/firstrun` is trust-on-first-use: it mints the owner token that `/export` takes, so gating it on
 * diagnostics would force exposing `/sql`, `/restore` and `/php` just to obtain the token. The
 * claim window is the unprovisioned state only; once `first_run_at` is set the object answers 409
 * and `?force=1` needs the owner token or diagnostics (enforced in the object).
 *
 * `/setup/cf/callback` and `/oidc` arrive as provider redirects carrying no header drupflare
 * controls; `state` authenticates them (constant-time match against the pending record).
 *
 * `/recover-token` is for a caller who has lost the owner token: a nonce whose hash the account's
 * `CONFIG_KV` holds is the credential, and it shares the owner check's failure budget.
 *
 * `/csp-report` takes a browser's violation report, which carries no credential; the Worker
 * answers it with a per-address budget and never addresses the object.
 */
export const PUBLIC_ROUTES = new Set([
	'/serve',
	'/firstrun',
	RECOVER_PATH,
	CSP_REPORT_PATH,
	'/setup/cf/callback',
	'/githook',
	'/oidc',
	// sign-in cannot require the credential it collects (nor sign-out the cookie it removes)
	LOGIN_PATH,
	LOGOUT_PATH
]);

/**
 * Routes that must never be reachable without PW_DIAGNOSTICS.
 *
 * A threat model, not a menu: `/sql` runs arbitrary SQL, `/export` dumps the database, `/restore`
 * overwrites it from a body, `/savenode` writes content, `/migrate` and `/bump` can wipe the page
 * cache or re-run migration, `/nativefetch` reaches outbound. `/php` runs one fixed statement.
 *
 * `/migrate`, `/bump`, `/invalidate`, `/armfill` and `/restore` are owner routes too; the owner
 * token is per site where this flag is per deployment.
 */
const DIAGNOSTIC_ROUTES = new Set([
	'/php',
	'/opcache',
	// opens a connection to the external database the HYPERDRIVE binding names
	'/backend',
	'/probe',
	'/mb',
	'/migrate',
	'/driver',
	'/drupal',
	'/stats',
	'/sql',
	'/txnprobe',
	'/armfill',
	'/keepwarm',
	'/fill',
	'/assemble',
	'/plan',
	'/serve-stats',
	'/bump',
	'/export',
	'/restore',
	'/restore-parts',
	'/pitr',
	'/queue',
	'/savenode',
	'/writeworkload',
	'/capability',
	'/tcp',
	'/ai',
	'/git',
	'/httpdrain',
	'/nativefetch',
	'/invalidate',
	'/fillwindow',
	'/heap',
	'/bootphase',
	'/ops',
	'/installable',
	'/install',
	'/writes',
	'/replica',
	'/files',
	'/enable',
	'/rebuild',
	'/fleet',
	'/health',
	'/setup/oidc'
]);

/**
 * Routes an OWNER reaches with a per-site token, without turning on diagnostics.
 *
 * A per-site token reaches these without `PW_DIAGNOSTICS=1`, which also exposes arbitrary SQL, a
 * whole-database overwrite and `/php`; taking your own data out (`/export`) must not need that.
 *
 * Most also stay in `DIAGNOSTIC_ROUTES`. `/updb` and `/modify` are owner-only: both change what the
 * site runs.
 */
export const OWNER_ROUTES = new Set([
	'/export',
	'/health',
	// cached paths, queue depth, recycles and the day's spend; owners read their own meters
	'/serve-stats',
	// the stored rebuild job alone, for a poll that must not pay for the full stats read
	'/rebuild-state',
	'/setup/cf',
	'/setup/mail',
	'/setup/oidc',
	'/git',
	// install and enable execute code the site did not ship with, so both take the owner token
	'/installable',
	'/install',
	'/install-lock',
	// WordPress plugin and theme install, rollback and delete; the files it stores run as code
	'/wp-packages',
	'/enable',
	// compiles the container or flushes every cache as a stepped job; writes the site's own caches
	'/rebuild',
	// reads when cron last ran, or asks the next alarm for one pass
	'/cron',
	// site maintenance (cache purge, migration, fill); the owner token is per site, the flag is not
	'/armfill',
	'/invalidate',
	'/bump',
	'/migrate',
	// repair levers with no diagnostics path: a fresh interpreter, and the ledger cut to its cap
	'/recycle',
	// allocates memory until the isolate is replaced; answers 404 unless `LADDER_PROBE` is set
	'/ladder',
	'/ledger-gc',
	// Strata's statement capture; the one Drupal config value an owner route writes
	'/strata-config',
	// Strata's S3 endpoint, bucket and credentials; the one route that writes a secret into config
	'/strata-store',
	// removes a module through Drupal's installer, after naming what still needs it
	'/uninstall',
	// the default and admin theme, the one Drupal setting an owner route picks besides Strata's
	'/theme-default',
	// issues a new owner token and refuses the old one
	'/rotate-token',
	// one read-only statement against the site database; whatever it writes is rolled back
	'/db-console',
	// sets a new password for user 1 and answers it once
	'/admin-password',
	// registers a file held only in R2: a streamed body written to the site's own bucket prefix
	'/file',
	// every module, theme and profile Drupal discovers, with its version and whether it is enabled
	'/extensions',
	// the settings, callable routes and limits, answered in the Worker like `/settings`
	'/.well-known/drupflare',
	// the update chain the alarm already runs; `site-do.ts` names "/updb" as its driver
	'/updb',
	// the file offload: queue, restore of offloaded files (`?rehydrate=1`) before leaving `FILES`
	'/mirror',
	// the operation registry, so `drangler` can list what a site can run without the flag
	'/ops',
	// recovery: a `/pitr` bookmark names a state the platform holds
	'/pitr',
	// recovery from a dump: a body names a state the caller invents, which the owner token already
	// can (`/modify` and `/install` run code the site did not ship); has its own body ceiling
	'/restore',
	// the same restore for a dump above that ceiling: parts of at most 1 MiB, then a commit
	'/restore-parts',
	// the bytes of files held only in R2, listed and streamed, so a copy of the site can carry them
	'/offloaded',
	// the accepted-write mark and the rows changed since it; owner-only, with no diagnostics path
	'/writemark',
	'/writechanges',
	// fleet reconciliation: reports what a site still owes and drives one step of it
	'/reconcile',
	// the addressable sweep; bounds what an indexer can make a site spend
	'/sweep',
	// recovery: a queue deeper than a batch resets the isolate inside the alarm (103 entries, every
	// render 500) where `recycleIfOversized()` cannot reach; draining is the lever
	'/queue',
	// uploaded module revisions, the delivery path with history
	'/modify',
	// runtime levers (the `plan` and `settings` KV keys)
	'/settings',
	// the tamper-evident log of owner calls, read by the owner
	'/audit',
	// which site this deployment serves on an unmapped host; answered in the Worker (CONFIG_KV)
	'/deployment',
	// wipes one site's object and forgets it; answered in the Worker (CONFIG_KV and FLEET_DB)
	'/retire',
	// the recovery page; `PW_DIAGNOSTICS` does not reach it (it installs code)
	SURFACE_PREFIX,
	// retired pages, answered with a redirect to their CMS screen before the credential check
	...LEGACY_PATHS
]);

/** an owner route that a browser reaches as a page, so a refusal is a redirect rather than a 401 */
export const SURFACE_ROUTES = new Set<string>([SURFACE_PREFIX]);

/**
 * Every path this Worker answers.
 *
 * A route absent from here is rewritten to `/serve` and rendered as a Drupal page, so its query
 * (`?client_id=`) reaches the fill queue, the page cache and the edge key.
 */
export const ROUTES = new Set([...PUBLIC_ROUTES, ...DIAGNOSTIC_ROUTES, ...OWNER_ROUTES]);

/** a function, because workerd refuses a main-module export that is not a function or a class */
export function routeTable(): {
	doRoute: Readonly<Record<string, string>>;
	public: ReadonlySet<string>;
	diagnostic: ReadonlySet<string>;
	owner: ReadonlySet<string>;
	all: ReadonlySet<string>;
} {
	return {
		doRoute: DO_ROUTE,
		public: PUBLIC_ROUTES,
		diagnostic: DIAGNOSTIC_ROUTES,
		owner: OWNER_ROUTES,
		all: ROUTES
	};
}

/** the object-internal path each Worker route is forwarded to */
export const DO_ROUTE: Record<string, string> = {
	'/heap': '/__heap',
	'/bootphase': '/__bootphase',
	'/ops': '/__ops',
	'/installable': '/__installable',
	'/install': '/__install',
	'/install-lock': '/__install-lock',
	'/wp-packages': '/__wp-packages',
	'/writes': '/__writes',
	'/replica': '/__replica',
	'/files': '/__files',
	'/enable': '/__enable',
	'/rebuild': '/__rebuild',
	'/php': '/__php',
	'/opcache': '/__opcache',
	'/backend': '/__backend',
	'/probe': '/__probe',
	'/mb': '/__mb',
	'/migrate': '/__migrate',
	'/driver': '/__driver',
	'/drupal': '/__drupal',
	'/stats': '/__stats',
	'/sql': '/__sql',
	'/txnprobe': '/__txnprobe',
	'/armfill': '/__armfill',
	'/cron': '/__cron',
	'/keepwarm': '/__keepwarm',
	'/serve': '/__serve',
	'/setup/cf': '/__cfoauth',
	'/setup/mail': '/__mailonboard',
	'/setup/oidc': '/__oidcsetup',
	'/oidc': '/__oidc',
	'/setup/cf/callback': '/__cfoauth',
	'/fill': '/__fill',
	'/assemble': '/__assemble',
	'/plan': '/__plan',
	'/serve-stats': '/__serve-stats',
	'/rebuild-state': '/__rebuild-state',
	'/bump': '/__bump',
	'/export': '/__export',
	'/restore': '/__restore',
	'/restore-parts': '/__restore-parts',
	'/offloaded': '/__offloaded',
	'/pitr': '/__pitr',
	'/writemark': '/__writemark',
	'/writechanges': '/__writechanges',
	'/queue': '/__queue',
	'/firstrun': '/__firstrun',
	'/savenode': '/__savenode',
	'/writeworkload': '/__writeworkload',
	'/capability': '/__capability',
	'/tcp': '/__tcp',
	'/ai': '/__ai',
	'/git': '/__git',
	'/githook': '/__githook',
	'/httpdrain': '/__httpdrain',
	'/nativefetch': '/__nativefetch',
	'/invalidate': '/__invalidate',
	'/health': '/__health',
	'/updb': '/__updb',
	'/mirror': '/__mirror',
	'/reconcile': '/__reconcile',
	'/sweep': '/__sweep',
	'/modify': '/__modify',
	'/audit': '/__audit',
	'/recycle': '/__recycle',
	'/ladder': '/__ladder',
	'/ledger-gc': '/__ledger-gc',
	'/strata-config': '/__strata-config',
	'/strata-store': '/__strata-store',
	'/uninstall': '/__uninstall',
	'/theme-default': '/__theme-default',
	'/rotate-token': '/__rotate-token',
	'/db-console': '/__db-console',
	'/admin-password': '/__admin-password',
	'/file': '/__file',
	'/extensions': '/__extensions'
};

/** paths a redirect must never capture (worker and object routes, the surface, derivatives) */
export const isReservedPath = (pathname: string): boolean =>
	pathname.startsWith('/__') ||
	ROUTES.has(pathname) ||
	isSpoolPath(pathname) ||
	pathname.startsWith(SURFACE_PREFIX) ||
	pathname.startsWith(`${IMAGE_ROUTE_PREFIX}/`);
