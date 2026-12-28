import { SELF, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { MIGRATE_TABLE, type SqlLike, ensureMigrateTable } from '../../src/db/dump/migrate';
import type { RenderRequest } from '../../src/drupal/php/site';
import {
	ZERO_DAY_METERS,
	dayMetersKey,
	readDayMeters,
	writeDayMeters
} from '../../src/ops/meters/day-meters';
import type { SitePhpDurableObject } from '../../src/site-do';

/**
 * The harness the ported serve-chain specs drive: a REAL `SitePhpDurableObject`, with the PHP
 * interpreter -- and only the interpreter -- replaced.
 *
 * Shared rather than copied into seven spec files, which is how harnesses drift. Real: storage,
 * alarms, `caches.default`, the FIFO gate, the front Worker, the packed migration chunks. Not
 * real: `php._run()`, stubbed by `stubRender()`.
 *
 * The `ctx.storage.sql` surface, same shape `drupal-schema.ts` declares.
 */
export type Sql = {
	exec: (
		text: string,
		...params: unknown[]
	) => { toArray(): Record<string, unknown>[]; rowsWritten: number; rowsRead: number };
	/** the platform's own byte count; a spec measuring stored bytes reads it rather than a sum */
	databaseSize?: number;
};

/** what `renderPage()`'s PHP prints, which is what `fillOne()` consumes */
export type RenderResult = {
	html?: string;
	status?: number;
	contentType?: string;
	renderMs?: number;
	bytes?: number;
	pageCache?: string;
	dynamicCache?: string;
	destructed?: unknown;
	error?: string;
	/** the render ended in `exit()` or `die()`, so the interpreter was dropped; see `settleReply()` */
	exited?: boolean;
	/** where a 3xx points; `renderPage()` has always reported it and the stub could not */
	location?: string | null;
	/** `Set-Cookie` lines, which is what makes a response uncacheable from the other direction */
	setCookie?: string[];
	/** who Drupal decided the render was for; anything but 0 must never reach the shared cache */
	uid?: number | null;
	/** Drupal's own `Cache-Control`; `no-store`, `no-cache` or `private` is a refusal to store */
	cacheControl?: string | null;
	/** the cache tags the render bubbled; a render with none is never stored */
	cacheTags?: string[];
	/** the request headers Drupal says the response depends on; `Cookie` alone on the stock pack */
	vary?: string | null;
	/** the response headers the fragment reports, which the host filters through its boundary */
	passHeaders?: Record<string, string>;
};

/** one entry into the stubbed interpreter, read back out of the emitted PHP fragment */
export type RenderCall = {
	path: string;
	bins: string[];
	destruct: string;
	/** the `scheme://host[:port]` the fragment renders absolute URLs against */
	origin: string;
	/** what Drupal will see as `REMOTE_ADDR`, and therefore what flood control keys on */
	clientIp: string;
	/** the inbound `Accept`, which decides whether Drupal wraps an AJAX response for an iframe */
	accept: string;
	/** every other inbound header handed to Drupal, absent when there was none */
	headers?: Record<string, string>;
	code: string;
};

/** what `fillOne()` hands back; the two outcomes share only `filled` and `remaining` */
export type FillOutcome = {
	filled: string | null;
	remaining: number;
	failed?: string;
	error?: string;
	raw?: string;
	attempts?: number;
	bytes?: number;
	renderMs?: number;
	pageCache?: string;
	dynamicCache?: string;
};

export type BumpResult = {
	generation: number;
	reason: string;
	purgedPages: number;
	/** stored shells dropped; a shell caches the shared region and no cache tag reaches it */
	purgedShells: number;
	/** compiled plans dropped; tag-scoped on a `cachetags` bump, all of them otherwise */
	purgedPlans: number;
	/** rows removed from `cache_dynamic_page_cache`, or -1 when the bin does not exist yet */
	purgedDynamic: number;
	requeued: number;
	droppedFromRequeue: number;
};

/**
 * The subset of the Durable Object a spec drives.
 *
 * Written out rather than inferred, and it is a platform limit rather than a preference:
 * `runInDurableObject` types its callback argument off `DurableObjectStub<O>`, and
 * `DurableObjectNamespace<T>` requires `T` to carry `[__DURABLE_OBJECT_BRAND]`. A plain JS
 * class does not, so `DurableObjectNamespace<SitePhpDurableObject>` fails to typecheck
 * ("Property '[__DURABLE_OBJECT_BRAND]' is missing") and the instance arrives as
 * `DurableObject`, on which none of these members exist. `cron-chain.spec.ts` and
 * `updb.spec.ts` narrow the same way for the same reason.
 */
export type ServeDo = {
	/** the pinned site name, learned from `observed` when none is pinned yet */
	siteName(observed?: string): string;
	/** the sites whose R2 prefix this site may read, from the platform's key in `CONFIG_KV` */
	trustedFileSources(): Promise<ReadonlySet<string>>;
	ctx: {
		/** `name` is set only for an object addressed through `idFromName()` */
		id: { name?: string };
		storage: {
			sql: Sql;
			getAlarm: () => Promise<number | null>;
			setAlarm: (at: number) => Promise<void>;
			deleteAlarm: () => Promise<void>;
			/** the one way a spec can make two writes observable together, which a raceable
			 * setup needs: each `sql.exec` autocommits, so a lane's alarm chain can catch up
			 * between them */
			transactionSync: <T>(fn: () => T) => T;
		};
	};
	/** the counted handle; `ctx.storage` above is the raw one the proxy wraps */
	storage: {
		getAlarm: () => Promise<number | null>;
		setAlarm: (at: number) => Promise<void>;
		put: (key: string | Record<string, unknown>, value?: unknown) => Promise<void>;
		delete: (key: string | string[]) => Promise<boolean | number>;
		sync: () => Promise<void>;
	};
	sql: Sql;
	env: Record<string, unknown>;
	php: unknown;
	/** when the resident interpreter booted; the young-interpreter hold reads it */
	phpBootedAt?: number;
	/** the end of that hold, or null */
	backgroundHold: () => number | undefined;
	/** stub for a parked HTTP yield; see `parkFetchDep` on the object */
	parkFetchDep?: typeof fetch;
	/** how the last parked render went, which is how a spec tells a park from a fall-through */
	lastPark?: { state: string; trips: number; why?: string };
	/** the memoised park state; `stubRender` sets it so a stubbed interpreter is not driven */
	parkInstall?: { state: 'installed' | 'ready' | 'absent' | 'failed'; armed: string[] };
	runJson: (code: string) => Promise<Record<string, unknown>>;
	/** the raw fragment seam under `runJson`; a spec reaches it to drive a trap */
	run: (code: string, after?: (out: string) => void) => Promise<string>;
	ensurePhp: () => Promise<{
		php: { _run: (code: string) => Promise<unknown> };
		binary: { wasmMemory?: WebAssembly.Memory };
		mysql?: { endRun?(): void };
	}>;
	heapNow: () => number;
	heapBytes: (binary: object) => Uint8Array;
	/** the cap on linear memory, or undefined while the governor is off */
	growthCap?: number;
	growthExempt?: number;
	growthRefusals?: number;
	governedRuns?: number;
	rolledBackRuns?: number;
	growthRoute?: string;
	opsJobStep: (
		name: string,
		args: string[],
		options: Record<string, unknown>
	) => Promise<unknown>;
	sliceWrites?: number;
	lastGoverned?: { at: number; fromBytes: number; toBytes: number; capBytes: number };
	recycleIfOversized: (reason: 'request' | 'alarm') => boolean;
	dropInterpreter: () => void;
	resetPhp: () => void;
	parkState: () => Promise<{ state: string; armed: string[] }>;
	/** what the current interpreter's host closures resolve `this` through */
	phpOwner?: { current: unknown };
	parkSockets?: { size: number };
	trappedRuns?: number;
	mountInfo?: object;
	heapsReused?: number;
	lastRecycle?: { at: number; bytes: number; reason: string; rebuild?: boolean };
	fetch: (request: Request) => Promise<Response>;
	execSql: (sql: string, params?: unknown) => { rows: Record<string, unknown>[] };
	/** how many result sets needed a wide-integer re-read this lifetime; see `src/db/wide-integers.ts` */
	wideRepairs?: number;
	txnSpeculative?: number;
	txnStatements?: number;
	/** speculative replays a table filter could have skipped; see `execTxn()` */
	txnSkippable?: number;
	txnSkippableStatements?: number;
	txnSkipUnparseable?: number;
	txnSkipUnattributed?: number;
	txnSkipOverlap?: number;
	txnSpeculativeWithRead?: number;
	txnSpeculativeNoRead?: number;
	alarm: (info?: AlarmInvocationInfo) => Promise<unknown>;
	/** the fleet inventory write the alarm performs; see `tests/integration/deployment/fleet-wire.spec.ts` */
	reportToFleet: () => Promise<void>;
	/** outbound calls the render in flight has deferred; see the re-drive in `fillOne()` */
	deferredInRender?: number;
	/** the last request-level re-drive, as `/serve-stats` reports it */
	lastRedrive?: {
		path: string;
		deferred: number;
		drained: number;
		deferredAgain: number;
		at: number;
		seq: number;
	};
	armFillAlarm: (delayMs?: number) => void;
	setAlarmAt: (atMs: number, exact?: boolean) => Promise<void>;
	/** an arm inside an event waits for the last event out; see `releaseArming()` */
	holdArming: () => void;
	releaseArming: () => void;
	armHolds: number;
	enqueueRefill: (path: string) => void;
	/** when the alarm this object last set is due; `armFillAlarm()`'s guard reads it */
	alarmDueMs?: number;
	/** when a visitor's request last reached the gated lane or left it */
	lastVisitorAt?: number;
	/** when the alarm chain last finished a fill */
	lastAlarmFillAt?: number;
	ensureServeTables: () => void;
	ensureHttpTables: () => void;
	queueDepth: () => number;
	/** the paths a render has proven cannot be stored */
	unstorablePaths: () => string[];
	/** the migration cursor as the object holds it, readable DURING an alarm rather than after */
	migrateCursorOrNull: () => { state?: string; chunk?: number; chunks?: number } | null;
	/** whether the object should drop its interpreter; reads the WHOLE isolate, not linear alone */
	oversized: () => boolean;
	/** wasm linear memory plus the JS-side mount bytes, which share one 128 MiB budget */
	isolateNow: () => number;
	generation: () => number;
	/** the authoritative commit sequence; advances on every invalidation, unlike `generation` */
	commitSeq: () => number;
	advanceCommit: () => number;
	/** persists what `advanceCommit()` buffered; `/__replica` answers the PERSISTED value, so a
	 * spec writing log rows past an unflushed sequence leaves them unreachable */
	flushCommitSeq: () => void;
	/** the origin Drupal renders against; a lane inherits the primary's and never pins its own */
	canonicalOrigin: (observed?: string | null) => string;
	/** whether this lane holds the session a cookie names, chasing one catch-up when it does not */
	sessionReach: (cookie: string) => Promise<'held' | 'absent' | 'unknown'>;
	/** how often chasing a missing session was tried and how often it worked */
	sessionCatchUps?: { tried: number; found: number };
	/** the replica stage, which is durable and only moves through a legal transition */
	replicaStage: () => string;
	setReplicaStage: (next: string) => { stage: string; moved: boolean; reason: string };
	/** the role, which comes from the object's own name rather than a deployment-wide var */
	isReplica: () => boolean;
	/** narrower: a pool lane has a stage lifecycle, a var-configured replica does not */
	isPoolLane: () => boolean;
	/** the way out of WITHDRAWN: reset to CREATED and ask the primary for a fresh copy */
	requestReadmission: () => Promise<{ asked: boolean; reason: string; stage: string }>;
	/** what the last advisory sweep found; one row read, no kernel boot */
	advisoryVerdict: () => import('../../src/ops/advisories').AdvisoryVerdict & {
		fresh: boolean;
		ageS: number;
	};
	/** empty and waiting on the primary, which is what the ask backoff is keyed on */
	awaitingCopy: () => boolean;
	copyBackoffMs: () => number;
	packGeneration: () => string | null;
	/** the primary's queue of lanes owed a copy; a repair outranks growth */
	laneRepairQueue: () => number[];
	enqueueLaneRepair: (lane: number) => number[];
	dequeueLaneRepair: (lane: number) => number[];
	/** the replication log's own storage handle, which the position helpers read */
	logStore: () => import('../../src/ops/replica/replication-log').LogStore;
	/** the primary half of replication: buffer during an invocation, seal at the end of it */
	ensureReplicationLog: () => void;
	bufferForReplication: (sql: string, params?: unknown) => void;
	sealGeneration: () => Promise<{ generation: number; statements: number } | null>;
	/** the whole invocation's invalidated cache tags, emptied on read */
	flushTagPurge: () => string[];
	/** latches after the first invalidation; every tier that stores something cacheable re-arms it */
	bumpCoalesced?: boolean;
	/** the scoped plan purge: flag at the write, judge against the complete tag set at the end */
	stalePlans: () => void;
	settlePlans: (tags: readonly string[]) => { purged: number; cleared: boolean };
	purgePlansFor: (tags?: string[]) => number;
	/** the last NON-EMPTY set, so a later request can observe it */
	lastInvalidatedTags?: string[];
	/** write forwarding: a lane collects during the invocation and flushes to the primary at the end */
	collectForward: (statements: readonly string[], payload: unknown) => void;
	flushForward: () => Promise<{
		action: string;
		reason: string;
		generation?: number;
	} | null>;
	/** the rowid partition the driver is told to mint from, so two lanes cannot name the same id */
	idPartition: () => { lane: number; lanes: number };
	/** served requests: counted in memory, folded into a row on the meters' own interval */
	flushServeRequests: () => number;
	serveRequests: () => number;
	/** the last catch-up round, so a spec can tell a promotion from a lane that never ran one */
	lastCatchUp?: unknown;
	/** the bulk copy that gets a replica to VERIFIED */
	tableNames: () => string[];
	provisionLane: (
		lane: number,
		cursor: import('../../src/ops/replica/restore').ProvisionCursor | undefined,
		budget?: number
	) => Promise<import('../../src/ops/replica/restore').ProvisionOutcome>;
	snapshotRows: (
		table: string,
		offset: number,
		limit: number
	) => { columns: string[]; rows: unknown[][] };
	applyRestoreChunk: (chunk: import('../../src/ops/replica/restore').RestoreChunk) => {
		ok: boolean;
		reason: string;
		stage: string;
		statements: number;
		missing: string[];
	};
	metaGet: (key: string, fallback?: string | null) => string | null;
	metaSet: (key: string, value: unknown) => void;
	/** the credentials held in key-value storage, which the SQL bridge cannot reach */
	secretStore: () => import('../../src/ops/site/secrets').SecretStore;
	readSecret: (key: string) => string | null;
	writeSecret: (key: string, value: string) => void;
	adoptSecrets: () => Promise<void>;
	gitCredential: (id: string) => { token: string; email: string; username: string };
	/** the deployment's mail vars merged with the site's settings and the Cloudflare grant */
	mailEnv: () => import('../../src/ops/mail').MailEnv;
	/** one live send, so `ready` can mean delivered rather than inferred */
	sendMailTest: (to: string) => Promise<Record<string, unknown>>;
	nowMs: () => number;
	harvestShellFor: (
		path: string,
		cookies: readonly string[],
		origin: string
	) => Promise<{ stored: boolean; reason: string; holes?: number; permissionsHash?: string }>;
	assembleFor: (
		path: string,
		cookie: string,
		origin: string
	) => Promise<import('../../src/do/types').ShellAssembly | undefined>;
	seedShellFrom: (
		path: string,
		cookie: string,
		origin: string
	) => Promise<import('../../src/do/types').ShellAssembly | undefined>;
	lastCron?: import('../../src/util/types').Stamped<Record<string, unknown>>;
	shellVerified: (path: string, hash: string, uid: string, harvestedAt: number) => boolean;
	/** the git tier: the remote list, the API, the sync engine and the alarm's poll */
	handleGit: (url: URL, deliverBase?: string) => Promise<Response>;
	/** the provider token the current `/git` call carried in its header; never stored */
	gitCallToken?: string | undefined;
	gitRemotes: () => { id: string; provider: string; repo: string; branch: string }[];
	gitSync: (
		remote: { id: string; provider: string; repo: string; branch: string; host?: string },
		sha: string,
		opts?: { apply: boolean; previewOf?: string | null }
	) => Promise<Record<string, unknown>>;
	gitPoll: (limit?: number) => Promise<Record<string, unknown>[]>;
	/** first-run provisioning: the state check, the durable marker, and what acts on it */
	neverMigrated: () => boolean;
	provisionRequested: () => boolean;
	requestProvision: () => Promise<void>;
	hasMigrationManifest: () => Promise<boolean>;
	migrateStepIfPending: () => Promise<Record<string, unknown> | null>;
	/** the memoised migrator, replaceable so a provisioning spec needs no packed chunks */
	_migrator?: unknown;
	/** the daily rows meter: the accumulator, its flush, and the read that does not write */
	rowsSinceFlush?: number;
	doRequestsSinceFlush?: number;
	/** writes not made because the row already held the value; see `metaSet()` */
	elidedWrites?: number;
	lastMeterFlushMs?: number;
	shouldFlushMeters: (nowMs?: number) => boolean;
	flushDailyRows: (nowMs?: number) => number;
	/** the four daily counters as one packed `cfw_meta` row; see `src/ops/meters/day-meters.ts` */
	storedMeters: (nowMs?: number) => import('../../src/ops/meters/day-meters').DayMeters;
	flushMeters: (nowMs?: number) => import('../../src/ops/meters/day-meters').DayMeters;
	dailyRows: (nowMs?: number) => number;
	bumpGeneration: (
		reason?: string,
		options?: { arm?: boolean; invalidatedTags?: string[]; scopedTo?: string[] }
	) => BumpResult;
	/** the version vector spool syncs from */
	spoolVector: () => import('../../src/ops/spool').SpoolStamps;
	/**
	 * the scoped purge, which is the path with the COMPLETE tag set.
	 *
	 * `bumpGeneration('cachetags')` fires on the first tag a save writes and cannot scope anything, so
	 * a spec asserting what a save reaches has to drive this instead.
	 */
	purgeForTags: (
		tags: readonly string[],
		reason?: string,
		opts?: { bump?: boolean }
	) => Record<string, unknown> & { shells: { dropped: number; kept: number; reasons: string[] } };
	fillOne: (
		targetPath?: string | null,
		bins?: string[],
		destruct?: boolean | string,
		/** method, body and content type, so a spec can drive a SUBMISSION rather than a GET */
		request?: RenderRequest
	) => Promise<FillOutcome>;
	strikeFillHead: (error: string) => number | null;
	handleIndex: (binary: never) => { id: number; add?: (o: object) => number } | null;
	pinHandles: (binary: never) => number;
	pinnedHandles?: Set<object>;
	/** the host bridge, so a spec can call a capability the way PHP does */
	installCapabilities: (binary: Record<string, (json: string) => string>) => void;
	queueDerivatives: (uri: string) => void;
	deriveStep: (
		transport?: import('../../src/ops/image/render-lane').DeriveTransport
	) => Promise<void>;
	/** the host's own view, handed to the PHP health layer; see `runHealthSelfTest()` */
	healthObservation: () => Record<string, unknown>;
	/** the crossing tally; `calls` is the per-statement census log, armed by assigning `[]` */
	crossings?: import('../../src/ops/crossings').CrossingTally;
	/** the per-table write tally, armed by assigning `emptyTally()` and read back in place */
	writeTally?: import('../../src/db/write/tally').WriteTally;
	/** the synchronous fast lane; a spec drives it directly to read the tier it chose */
	serveFromStorage: (url: URL) => Response | undefined;
	/** the in-memory attempt log `/__capability` reports; refusals carry their reason */
	mails?: Array<{
		to: unknown;
		subject: unknown;
		bytes: number;
		transport: string | null;
		refusal?: string;
	}>;
	lastMailDrain?: import('../../src/util/types').Stamped<Record<string, unknown>>;
	adoptSettings: () => Promise<void>;
	handle: (request: Request, url: URL) => Promise<Response>;
	degradation: (nowMs?: number) => import('../../src/ops/meters/degrade').Degradation;
	shellCandidates: () => {
		safe: number;
		unsafe: number;
		reasons: Record<string, number>;
		answerable: boolean;
		how: string;
	};
	invalidateOnCoreUpgrade: () => { deleted: number } | undefined;
	queueHttp: (url: string, method?: string, body?: string) => void;
	httpCacheGet: (
		url: string,
		method?: string,
		body?: string
	) => { status: number; headers: Record<string, string>; body: string } | undefined;
	countOrNull: (table: string) => number | null;
	drainHttpQueue: (limit?: number) => Promise<{
		drained: Record<string, unknown>[];
		remaining: number;
	}>;
	serveTablesReady?: boolean;
	lastRenderMs?: number;
	/** wall time of a fill that also booted; diagnostics only, never an estimate */
	lastBootInclusiveMs?: number;
	renderClockUnmeasurable?: boolean;
	heapRestore?: Record<string, unknown> | null;
};

type Expect<T extends true> = T;

/** fails to typecheck when ServeDo names a member the class does not have */
export type ServeDoIsClassSubset = Expect<
	[Exclude<keyof ServeDo, keyof SitePhpDurableObject>] extends [never] ? true : false
>;

/** every `x-cfw-*` header the original suite's `serve()` read, plus the body */
export type ServeProbe = {
	status: number;
	cache: string | null;
	doCache: string | null;
	edge: string | null;
	edgePut: string | null;
	deny: string | null;
	generation: number;
	inline: string | null;
	renderClock: string | null;
	budgetMs: number;
	estimateMs: number;
	missMs: number;
	hitMs: number;
	renderMs: number;
	phpBooted: string | null;
	lane: string | null;
	gateActive: string | null;
	gateQueued: string | null;
	queueDepth: number;
	migrate: string | null;
	retryAfter: string | null;
	cacheControl: string | null;
	contentType: string | null;
	/** where a 3xx points; a redirect with none is a dead end the visitor cannot follow */
	location: string | null;
	body: string;
	/** anything the named fields above do not cover */
	header: (name: string) => string | null;
};

/** the `/__serve-stats` body, as far as these specs read it */
export type ServeStats = {
	cached: { path: string; status: number; bytes: number; render_ms: number }[];
	queue: { path: string; attempts: number; last_error: string | null }[];
	alarmFirings: number;
	generation: number;
	bumps: number;
	lastBump: string | null;
	serveRequests: number;
	storageLaneServes: number;
	phpLaneEntries: number;
	gate: {
		maxConcurrent: number;
		active: number;
		queued: number;
		completed: number;
		order: string[];
	};
	semaphoreHeld: number | null;
	httpQueue: number | null;
	lastHttpDrain: { drained?: Record<string, unknown>[]; remaining?: number } | null;
	lastMirrorDrain: { budgetSpent?: { used: number; budget: number }; mirrored?: number } | null;
	mailQueue: number | null;
	lastMailDrain: {
		sent?: Record<string, unknown>[];
		remaining?: number;
		refusal?: string;
		error?: string;
	} | null;
	asyncifyCalls: number;
	phpBooted: boolean;
	migrate: { chunk: number; chunks: number; state: string } | null;
	lastAlarmOutcome: unknown;
	rowsWritten: number;
	lastGc: Record<string, unknown> | null;
};

/**
 * An object of its own, NEVER PROVISIONED: no database, no cursor, nothing to render from.
 *
 * That second half used to be invisible, because an object in this state answered `warming` on
 * every request forever and a cold-MISS assertion could not tell the two apart. It can now --
 * `/__serve` asks for provisioning and returns the `migrating` placeholder -- so a spec asserting a
 * cold MISS wants {@link provisionedSite}, and only a spec asserting FIRST-RUN behaviour wants this.
 */
export function freshSite() {
	return env.SITE.get(env.SITE.newUniqueId());
}

/**
 * Stamps the migration cursor `done`, which is the state every provisioned site is in.
 *
 * The CURSOR and not the in-memory `migrated` flag, and the difference is load-bearing: the flag is
 * discarded on eviction, so a spec that evicts would silently drop back to the never-provisioned
 * branch and assert against the wrong placeholder. `ensureMigrateTable()` rather than a copy of the
 * DDL, so a schema change cannot leave the fixture writing to a table shaped like last month's.
 */
export function markProvisioned(site: ServeDo, generation = 'test-fixture'): void {
	ensureMigrateTable(site.sql as SqlLike);
	site.sql.exec(
		`INSERT INTO ${MIGRATE_TABLE} (id, generation, chunk, chunks, statements, rows_written,
			state, error, started_at, updated_at)
		 VALUES (1, ?, 0, 0, 0, 0, 'done', NULL, 0, 0)
		 ON CONFLICT(id) DO UPDATE SET state = 'done'`,
		generation
	);
}

/**
 * A fresh object that has already been provisioned: no warm state, but a database to render from.
 *
 * This is what "a cold object" means everywhere except the first-run specs -- cold is about the
 * INTERPRETER and the page cache, not about whether the site exists.
 */
export async function provisionedSite(): Promise<DurableObjectStub> {
	const stub = freshSite();
	await inObject(stub, (site) => markProvisioned(site));
	return stub;
}

/** the object the Worker in front reaches for `?site=<name>`, which is how the two lanes meet */
export function namedSite(name: string) {
	return env.SITE.get(env.SITE.idFromName(name));
}

/**
 * The same object, provisioned.
 *
 * The Worker-side counterpart of {@link provisionedSite}: a spec that drives `/serve` through the
 * front end and expects a MISS needs the object to have a database, or the first request is the
 * first-run placeholder and carries no `x-cfw-cache` at all.
 */
export async function provisionedNamedSite(name: string): Promise<DurableObjectStub> {
	const stub = namedSite(name);
	await inObject(stub, (site) => markProvisioned(site));
	return stub;
}

/** Runs `fn` against the real instance, narrowed to the surface above. */
export function inObject<T>(
	stub: DurableObjectStub,
	fn: (site: ServeDo) => T | Promise<T>
): Promise<T> {
	return runInDurableObject(stub, (instance) => fn(instance as unknown as ServeDo));
}

/**
 * Replaces the interpreter with a function of the path.
 *
 * `php` is a non-null marker because that is what the module tests: a MISS refuses to render
 * inline when `this.php` is null. It CANNOT cover anything whose failure is inside Drupal -- a
 * stub keyed on the path agrees with the JS half by construction.
 *
 * **AND IT HAS TO SAY THE PARK IS NOT INSTALLED, or the stub is silently bypassed.**
 * `runJsonMaybeParked()` calls `runJson` only when no trap class is armed; with one armed it drives
 * `drivePark`, which goes through `run()` and reaches the REAL interpreter. Once `blockingOutbound`
 * became true the `fetch` class armed on every site, so every `stubRender` spec started driving the
 * real thing -- mostly invisibly, because a stub keyed on the path answers the same shape either
 * way, and visibly in one place: `serve-chain` read a render estimate of -1 from a real interpreter
 * running a fragment written for the stub. A stubbed interpreter genuinely cannot park, so the
 * memoised state says so rather than production learning about the harness.
 *
 * @returns the calls made, decoded out of the PHP fragment the module emitted
 */
export function stubRender(
	site: ServeDo,
	render: (call: RenderCall) => RenderResult | Promise<RenderResult>
): RenderCall[] {
	const calls: RenderCall[] = [];
	site.php = { stubbed: true };
	site.parkInstall = { state: 'ready', armed: [] };
	site.runJson = async (code) => {
		const call = decodeRenderCall(code);
		calls.push(call);
		return (await render(call)) as Record<string, unknown>;
	};
	return calls;
}

/** the default stub: one small page per path, reporting a render cost the host cannot measure */
export function pageFor(path: string, renderMs = 42): RenderResult {
	const html = `<html><head><title>${path}</title></head><body>page ${path}</body></html>`;
	return {
		html,
		status: 200,
		contentType: 'text/html; charset=utf-8',
		renderMs,
		bytes: html.length,
		pageCache: 'MISS',
		dynamicCache: 'MISS',
		cacheTags: ['rendered']
	};
}

/**
 * Reads the path, the bins and the destruct argument back out of the emitted fragment.
 *
 * Matching the fragment rather than intercepting `fillOne()` is the same
 * trick `cron-chain.spec.ts` uses: it proves the module put the caller's path and bins into the
 * PHP it emitted. The path arrives JSON-stringified twice on the way in -- once for the payload,
 * once to make it a PHP string literal -- so what lands in the source is
 * `json_decode("\"/user/login\"")`.
 */
export function decodeRenderCall(code: string): RenderCall {
	const path = /json_decode\("\\"(.*?)\\""\)/.exec(code)?.[1] ?? '';
	const rawBins = /json_decode\("(\[.*?\])", true\)/.exec(code)?.[1] ?? '[]';
	let bins: string[] = [];
	try {
		bins = JSON.parse(rawBins.replace(/\\"/g, '"')) as string[];
	} catch {
		bins = [];
	}
	// anchored on the ASSIGNMENT so it cannot match `function cfw_serve($path, $destruct = true`,
	// and stopped at the first comma so the request arguments that now always follow -- method,
	// body, content type, cookie, origin -- do not land in the destruct field
	const destruct = /=\s*cfw_serve\(\$path, ([^,)]*)/.exec(code)?.[1] ?? '';
	const origin = /\$origin = json_decode\("\\"(.*?)\\""\)/.exec(code)?.[1] ?? '';
	// BY POSITION, not by "the last one". Reading the trailing arguments off the end broke silently
	// the first time one was appended: `accept` went on after `clientIp`, so a spec asserting the
	// visitor address read the Accept header instead and got an empty string with nothing to
	// explain it. The order here is the order `cfw_serve()` declares.
	// terminated on `);` FOLLOWED BY A NEWLINE, not on the first `;`. A real `Accept` carries one
	// inside it (`*/*; q=0.01`), so a `[^;]*` bound stops in the middle of the argument list and
	// matches nothing at all
	const call = /=\s*cfw_serve\(\$path,[\s\S]*?\);\n/.exec(code)?.[0] ?? '';
	const args = [...call.matchAll(/json_decode\("\\"([^"\\]*)\\""\)/g)].map((m) => m[1] ?? '');
	const [, , , cookieArg, originArg, clientIp = '', accept = ''] = args;
	void cookieArg;
	void originArg;
	// the last argument is an object, so the string-literal match above never reads it
	const rawHeaders = /json_decode\("(\{.*?\})", true\)/.exec(call)?.[1];
	const headers =
		rawHeaders === undefined || rawHeaders === '{}'
			? {}
			: { headers: JSON.parse(rawHeaders.replace(/\\"/g, '"')) as Record<string, string> };
	return { path, bins, destruct, origin, clientIp, accept, ...headers, code };
}

/**
 * One `/__serve` against the object, bypassing the Worker and its edge cache.
 *
 * `init` reaches the request the object sees, which is how a spec drives the two things the lane
 * split reads off the request rather than the URL: a session cookie, and an `Accept` that makes the
 * request a browser navigation.
 */
export async function serveDirect(
	site: ServeDo,
	path: string,
	query = '',
	init: RequestInit = {}
): Promise<ServeProbe> {
	const res = await site.fetch(
		new Request(`https://do.local/__serve?path=${encodeURIComponent(path)}${query}`, init)
	);
	return probe(res);
}

/** a session-shaped cookie, matching what `hasSessionCookie()` recognises */
export const SESSION_COOKIE = `SESS${'0123456789abcdef'.repeat(2)}`;

/** the headers a logged-in browser sends */
export function asBrowser(cookie?: string): RequestInit {
	return {
		headers: {
			accept: 'text/html,application/xhtml+xml',
			...(cookie === undefined ? {} : { cookie })
		}
	};
}

/** one `/serve` through the Worker, so the edge tier and the generation pointer are involved */
export async function serveThroughWorker(
	siteName: string,
	path: string,
	query = ''
): Promise<ServeProbe> {
	const res = await SELF.fetch(
		`https://cfw.local/serve?site=${siteName}&path=${encodeURIComponent(path)}${query}`
	);
	return probe(res);
}

/** the header bag the original suite's `serve()` built, kept field for field */
export async function probe(res: Response): Promise<ServeProbe> {
	const num = (name: string, fallback = -1) => {
		const raw = res.headers.get(name);
		return raw === null ? fallback : Number(raw);
	};
	return {
		status: res.status,
		cache: res.headers.get('x-cfw-cache'),
		doCache: res.headers.get('x-cfw-do-cache'),
		edge: res.headers.get('x-cfw-edge'),
		edgePut: res.headers.get('x-cfw-edge-put'),
		deny: res.headers.get('x-cfw-deny'),
		generation: num('x-cfw-generation'),
		inline: res.headers.get('x-cfw-inline'),
		renderClock: res.headers.get('x-cfw-render-clock'),
		budgetMs: num('x-cfw-inline-budget-ms'),
		estimateMs: num('x-cfw-inline-estimate-ms'),
		missMs: num('x-cfw-miss-ms'),
		hitMs: num('x-cfw-hit-ms'),
		renderMs: num('x-cfw-render-ms'),
		phpBooted: res.headers.get('x-cfw-php-booted'),
		lane: res.headers.get('x-cfw-lane'),
		gateActive: res.headers.get('x-cfw-gate-active'),
		gateQueued: res.headers.get('x-cfw-gate-queued'),
		queueDepth: num('x-cfw-queue-depth'),
		migrate: res.headers.get('x-cfw-migrate'),
		retryAfter: res.headers.get('retry-after'),
		cacheControl: res.headers.get('cache-control'),
		contentType: res.headers.get('content-type'),
		location: res.headers.get('location'),
		body: await res.text(),
		header: (name) => res.headers.get(name)
	};
}

export async function statsOf(site: ServeDo): Promise<ServeStats> {
	const res = await site.fetch(new Request('https://do.local/__serve-stats'));
	return (await res.json()) as ServeStats;
}

/** a stored page, inserted as data rather than rendered; the row IS the page cache */
export function seedPage(site: ServeDo, path: string, html: string, renderMs = 120) {
	site.ensureServeTables();
	site.sql.exec(
		`INSERT INTO cfw_page (path, status, content_type, html, rendered_at, render_ms)
		 VALUES (?, 200, 'text/html; charset=utf-8', ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET html = excluded.html, render_ms = excluded.render_ms`,
		path,
		html,
		Date.now(),
		renderMs
	);
}

/**
 * The same, stored the way a real fill stores one: with its tags and their checksum.
 *
 * A page seeded without them has no usable checksum, so `bumpGeneration()` still marks it eagerly
 * and a spec resting on `seedPage()` alone cannot see the lazy path at all. Creates the `cachetags`
 * rows too, because the checksum is a sum over them and a page whose tags have no counters is
 * indistinguishable from one whose counters are all zero.
 */
export function seedTaggedPage(site: ServeDo, path: string, html: string, tags: readonly string[]) {
	site.ensureServeTables();
	site.sql.exec(
		`CREATE TABLE IF NOT EXISTS cachetags (tag TEXT PRIMARY KEY, invalidations INTEGER NOT NULL DEFAULT 0)`
	);
	for (const tag of tags) {
		site.sql.exec(
			'INSERT INTO cachetags (tag, invalidations) VALUES (?, 0) ON CONFLICT(tag) DO NOTHING',
			tag
		);
	}
	const checksum = Number(
		site.sql
			.exec(
				`SELECT COALESCE(SUM(invalidations), 0) AS s FROM cachetags WHERE tag IN (${tags.map(() => '?').join(',')})`,
				...tags
			)
			.toArray()[0]?.['s'] ?? 0
	);
	site.sql.exec(
		`INSERT INTO cfw_page (path, status, content_type, html, rendered_at, render_ms, tags, tag_checksum)
		 VALUES (?, 200, 'text/html; charset=utf-8', ?, ?, 120, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET
		   html = excluded.html, tags = excluded.tags, tag_checksum = excluded.tag_checksum,
		   stale_at = NULL`,
		path,
		html,
		Date.now(),
		JSON.stringify([...tags]),
		checksum
	);
}

/** moves a tag's counter the way `Cache::invalidateTags()` does, without running Drupal */
export function invalidateTag(site: ServeDo, tag: string) {
	site.sql.exec(
		'INSERT INTO cachetags (tag, invalidations) VALUES (?, 1) ON CONFLICT(tag) DO UPDATE SET invalidations = invalidations + 1',
		tag
	);
}

/**
 * Queues a path the way the module does: the row, then the object's own `armFillAlarm()`.
 *
 * Arming through the module rather than calling `setAlarm()` here matters -- an earlier
 * draft inserted the row only, nothing woke the chain, and three assertions passed for the wrong
 * reason because the polling request rendered the page inline instead.
 *
 * `arm: false` is for the specs where something OTHER than the alarm is the driver under test: an
 * alarm chain racing a warm window fills the paths the window was supposed to fill, and the
 * window's bound assertions then read an already-empty queue.
 */
export function queuePath(site: ServeDo, path: string, { arm = true }: { arm?: boolean } = {}) {
	site.ensureServeTables();
	site.sql.exec(
		'INSERT INTO cfw_fill_queue (path, queued_at) VALUES (?, ?) ON CONFLICT(path) DO NOTHING',
		path,
		Date.now()
	);
	if (arm) site.armFillAlarm();
}

/**
 * Puts a chosen number on a day's row counter, the way the object stores it.
 *
 * The four daily meters share one packed `cfw_meta` row now, so a spec that writes
 * `rows_written_<date>` is writing a key the object only reads while that row is absent -- which is
 * a migration path, not the steady state, and a spec resting on it would pass for the wrong reason.
 */
export function seedDailyRows(
	site: Pick<ServeDo, 'metaGet' | 'metaSet'>,
	rows: number,
	atMs = Date.now()
): void {
	const key = dayMetersKey(atMs);
	const stored = readDayMeters(site.metaGet(key)) ?? ZERO_DAY_METERS;
	site.metaSet(key, writeDayMeters({ ...stored, rows }));
}

/** `Date.now()` cannot be advanced here, so a render that must be timeable awaits a real tick */
export const tick = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the alarm handler until the object reports the chain settled.
 *
 * It asks the OBJECT whether it settled rather than trusting the return value:
 * `runDurableObjectAlarm()` answers false both when nothing was scheduled and when the runtime
 * already fired it, and an alarm armed at +1 ms routinely lands before the next line of a spec.
 *
 * @returns how many firings this driver performed itself
 */
export async function driveAlarms(
	stub: DurableObjectStub,
	settled: (site: ServeDo) => boolean | Promise<boolean>,
	tries = 25
): Promise<number> {
	let firings = 0;
	for (let i = 0; i < tries; i++) {
		if (await inObject(stub, settled)) return firings;
		if (await runDurableObjectAlarm(stub)) firings++;
		else await tick(5);
	}
	return firings;
}
