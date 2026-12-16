import { ROUTES } from './routes/index';

/** routes that check the lease, or reach `advanceStepJob`, before they run PHP or drop the interpreter */
export const SELF_GUARDED_ROUTES: ReadonlySet<string> = new Set([
	// routes/rebuild.ts:51 answers 202 busy before startRebuild, the drop and advanceRebuild
	'/__rebuild',
	// routes/packages.ts enable() answers its poll shape (202) or 409 under a lease before any drop or PHP
	'/__enable'
]);

/** routes that keep their own handling while a job is open (routes/serve.ts:189) */
export const OWN_HANDLING_ROUTES: ReadonlySet<string> = new Set([
	// the page serve; it runs PHP and is left to its own handling
	'/__serve'
]);

/** routes with no PHP and no interpreter drop, so they answer under a lease */
export const LEASE_FREE_ROUTES: ReadonlySet<string> = new Set([
	// diagnostics.ts:22 selectBackend and backendExec only
	'/__backend',
	// diagnostics.ts:222 drainHttpQueue, which fetches in JS (outbound.ts:357)
	'/__httpdrain',
	// diagnostics.ts:185 queueHttp, drainHttpQueue and a read of cfw_http_cache
	'/__ai',
	// auth.ts:38 host OIDC exchange and meta rows
	'/__oidc',
	// auth.ts:111 meta rows and a discovery fetch
	'/__oidcsetup',
	// auth.ts:175 CONFIG_KV proof spend and secret store
	'/__recover-token',
	// auth.ts:253 secret store and audit append
	'/__rotate-token',
	// auth.ts:281 secret store comparison
	'/__ownercheck',
	// audit.ts:110 audit log reads and the chain check
	'/__audit',
	// spool.ts:9 version vector reads
	'/__spool',
	// serve.ts:541 cfw_fill_queue reads and delete
	'/__queue',
	// ladder.ts:11 JS buffers, gated by LADDER_PROBE
	'/__ladder',
	// owner.ts:20 storage bookmarks
	'/__pitr',
	// owner.ts:137 dumpChunk and dumpDatabase reads
	'/__export',
	// writes.ts:28 tally and schema reads
	'/__writes',
	// writes.ts:117 alarm/mirrors.ts offload, R2 and SQL only
	'/__mirror',
	// mark.ts:25 mark table reads and writes
	'/__writemark',
	// mark.ts:87 change manifest reads
	'/__writechanges',
	// file.ts:13 R2 put of an offloaded file, no PHP
	'/__file',
	// mail.ts:139 Cloudflare OAuth exchange and meta rows
	'/__cfoauth',
	// mail.ts:42 Cloudflare API and mail-setup.ts:22 host-side test send
	'/__mailonboard',
	// lifecycle.ts:74 chooseOrigin over meta
	'/__origin',
	// lifecycle.ts:91 SQL counts
	'/__deployment',
	// lifecycle.ts:121 ledger and repair reads, meta on ?clear=1
	'/__health',
	// lifecycle.ts:185 gcHealthLedger
	'/__ledger-gc',
	// lifecycle.ts:1063 read-only statement in a rolled-back transaction
	'/__db-console',
	// fill.ts:425 one setAlarm
	'/__armfill',
	// fill.ts:39 bumpGeneration (invalidate.ts), SQL and alarm only
	'/__bump',
	// packages.ts:333 cfw_module_file read
	'/__moduleasset',
	// packages.ts:363 file store reads, R2 for evicted files
	'/__filebytes',
	// packages.ts:200 installableVerdict, a cached metadata fetch (do/packages.ts:62)
	'/__installable',
	// offloaded.ts:118 file reads and R2 streams
	'/__offloaded',
	// serve-stats is read-only except its first park probe and ?exec=1 (routes/serve.ts:591, 596)
	'/__serve-stats',
	// one cfw_meta row and no PHP, so a poll during a slice answers instead of waiting for it
	'/__rebuild-state'
]);

/** whether the front gate applies to this path: a route of the table that is none of the lists above */
export function isGatedRoute(pathname: string): boolean {
	return (
		Object.hasOwn(ROUTES, pathname) &&
		!SELF_GUARDED_ROUTES.has(pathname) &&
		!OWN_HANDLING_ROUTES.has(pathname) &&
		!LEASE_FREE_ROUTES.has(pathname)
	);
}
