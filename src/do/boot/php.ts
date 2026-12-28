import { withMask } from '@drupflare/cartridge/mask';
import { PHP_CODEC } from '@drupflare/durabledb/codec';
import { PhpBase, type PhpBaseModuleFactory, type PhpRuntimeArgs } from 'php-wasm/PhpBase';
import { backendNeedsPark, selectBackend, type BackendEnv } from '../../db/backend';
import { HeapChunkDigestError } from '../../db/heap-store';
import { tallyBootImage, type BootRestoreReads } from '../../ops/boot-image';
import { SHIPPED_CAPABILITIES } from '../../ops/catalog';
import { recordEncounter } from '../../ops/cold/encounter';
import { emptyCrossings, wrapCrossings } from '../../ops/crossings';
import { recordHostCalls } from '../../ops/host-record';
import { packOutput, type PhpOutputBuffer } from '../../ops/packed-output';
import { parkEnabled } from '../../ops/park';
import { enforceReadOnly } from '../../ops/replica/policy';
import { writeForwardEnabled } from '../../ops/replica/write-forwarding';
import {
	DEFAULT_OPCACHE_MODE,
	opcacheIni,
	opcacheMode,
	type OpcacheMode
} from '../../runtime/opcache';
import { clockFor, installClock, type PhpClock } from '../../runtime/virtual-clock';
import type { PhpInstance, SitePhpDurableObject } from '../../site-do';
import { ARGON2_FIX, installArgon2 } from '../../site/shims/argon2-fix';
import { BCRYPT_FIX, installBcrypt } from '../../site/shims/bcrypt-fix';
import { BROTLI_FIX, installBrotli } from '../../site/shims/brotli-fix';
import { CURL_FIX } from '../../site/shims/curl-fix';
import { EXTENSIONS_FIX } from '../../site/shims/extensions-fix';
import { ICONV_FIX } from '../../site/shims/iconv-fix';
import { MB_FIX } from '../../site/shims/mb-fix';
import { MYSQLI_FIX } from '../../site/shims/mysqli-fix';
import { OPENSSL_FIX, installSign } from '../../site/shims/openssl-fix';
import { SODIUM_FIX } from '../../site/shims/sodium/fix';
import { installSodium } from '../../site/shims/sodium/lib';
import { DISABLED, STANDIN_FIX } from '../../site/shims/standin-fix';
import { XMLWRITER_FIX } from '../../site/shims/xmlwriter-fix';
import { ZLIB_FIX, installZlib } from '../../site/shims/zlib-fix';
import { ZSTD_FIX, installZstd } from '../../site/shims/zstd-fix';
import { errorMessage } from '../../util/errors';
import { installTagBridge } from '../../wordpress/tags/bridge';
import { HeapRestoreIncomplete, heapRestoreChunkBudget, heapSnapshotEnabled } from '../alarm';
import {
	ARENA_WAIT_MS,
	ArenaBusy,
	acquireArenaWithin,
	arenaBytesOf,
	currentArenaBytes,
	initialBytesOf,
	newMemory,
	noteGrant,
	watermarkBytesOf
} from '../arena';
import { installGrowthCap, noteGrowthRefusal, syncGrowthCap } from '../growth/cap';
import { loadedWeightsOf, plannerOn } from '../growth/weights';
import { forwardTo } from '../helpers';
import {
	INTERPRETER_MEMORY,
	isolateResidency,
	markPagedInterpreter,
	shimGlobals,
	takeSpareMemory
} from '../isolate';
import { keelTrace, keelTraceOn } from '../keel-trace';
import { installMysqlBridge } from '../mysql-bridge';
import { restorePagedBoot, type PagedBootImage } from '../paged-image-boot';
import { installPgBridge } from '../pg-bridge';
import { dropIfIdle } from '../recycle';
import { assertSessionFree } from '../slice-lease';
import type { PhpOutputEvent, SiteBinary } from '../types';
import { rekeyHotRestore } from './heap-image';
import {
	bootImageBakeEnabled,
	planBootImage,
	planPages,
	restoreBootImage,
	skippedPlan,
	type BootImagePlan
} from './image';
import { markRestore, restoreKilled } from './restore-mark';
import { treeBootFor } from './tree';

/** the binary seam; site-do.ts imports it because wrangler aliases that exact specifier */
export type PhpSeam = {
	factory: unknown;
	module: WebAssembly.Module;
	/** a translated module's pager imports, the memory it was built over and its grow answer */
	elastic?: {
		/** the physical memory: identity pages, the page table and the frames */
		memory: WebAssembly.Memory;
		/** the pager's `folio` imports */
		imports: Record<string, Record<string, unknown>>;
		/** answers `emscripten_resize_heap`; the logical size is the pager's, not the memory's */
		resize: (requested: number) => number;
		/** what the elastic glue reads from `Module`: the logical heap and its view hook */
		moduleArgs: Record<string, unknown>;
		/** the address below which the module reads memory directly, when it is not the module's own */
		pin?: number;
		/** bytes the session holds: the physical memory and its page pool */
		held?: () => number;
		/** set once the session's interpreter has booted; a second boot over it is refused */
		bound?: boolean;
		/** the cycle collector stays off for the whole boot, so no root is ever buffered */
		gcOff?: boolean;
		/** the published paged image this session may restore, or why it may not */
		image?: PagedBootImage;
	};
};

/** the boot ini a paged lane adds: a runtime `gc_disable()` was seen not to hold across slices */
export function pagedIni(elastic: PhpSeam['elastic']): string[] {
	return elastic?.gcOff ? ['zend.enable_gc=0'] : [];
}

/**
 * The interpreter, built the way prof.js builds it (static-free-v1, so recorded per-query numbers
 * stay comparable).
 */
export class PhpStatic extends PhpBase {
	/** the raw entry point php-wasm's published types omit; `run()` is a wrapper over it */
	declare _run: (code: string) => Promise<unknown>;

	/** the clock PHP reads, when `VIRTUAL_CLOCK` is on */
	readonly clock?: PhpClock;

	constructor(
		seam: PhpSeam,
		args: PhpRuntimeArgs = {},
		diag: string[] = [],
		mode: OpcacheMode = DEFAULT_OPCACHE_MODE,
		memory?: WebAssembly.Memory,
		onMemory?: (memory: WebAssembly.Memory) => void,
		clock?: PhpClock
	) {
		const t0 = Date.now();
		const note = (m: string) => diag.push(`+${Date.now() - t0}ms ${m}`);
		// php-wasm types the loader's `default` as a constructor but real builds export a factory
		// (upstream mismatch)
		super(
			Promise.resolve({ default: seam.factory }) as unknown as Promise<PhpBaseModuleFactory>,
			{
				...args,
				ini: [
					// the opcache seam; `OPCACHE_MODE` selects the arm
					...opcacheIni(mode),
					...pagedIni(seam.elastic),
					// not a guard: `USE_ZEND_ALLOC=0` turns the enforcing allocator off
					// (an 8M cap held 38 MB)
					'memory_limit=96M',
					// removed so `STANDIN_FIX` can declare degraded versions under the same names
					`disable_functions=${DISABLED.join(',')}`,
					// PHP_INI_PERDIR, so only boot can set it; the upload parser is userland here
					'session.upload_progress.enabled=0',
					// no stack arguments in fatal error output
					'fatal_error_backtraces=0',
					// uploads are parsed in userland, so PHP's own handling stays off
					'file_uploads=0',
					'expose_php=0',
					'allow_url_include=0'
				].join('\n'),
				printErr: (t: string) => note(`err: ${t}`),
				onAbort: (what: unknown) => note(`abort: ${what}`),
				instantiateWasm(
					imports: WebAssembly.Imports,
					receiveInstance: (
						instance: WebAssembly.Instance,
						module: WebAssembly.Module
					) => void
				) {
					if (memory) (imports.env as Record<string, unknown>).memory = memory;
					if (seam.elastic) {
						Object.assign(imports, seam.elastic.imports);
						(imports.env as Record<string, unknown>).emscripten_resize_heap =
							seam.elastic.resize;
					}
					if (clock) installClock(imports, clock);
					WebAssembly.instantiate(seam.module, imports)
						.then((instance) => {
							receiveInstance(instance, seam.module);
							// the glue set the module's own pin, so a pinned layout overrides it after
							const pin = seam.elastic?.pin;
							if (pin !== undefined)
								(instance.exports['cfw_pin'] as WebAssembly.Global).value = pin;
							// the imported memory, or the one a binary that defines its own exports
							const own = (instance.exports as { memory?: unknown }).memory;
							const held =
								memory ?? (own instanceof WebAssembly.Memory ? own : undefined);
							if (held) onMemory?.(held);
							note('instantiated');
						})
						.catch((e: any) => note(`FAILED: ${e?.message ?? e}`));
					return {};
				}
			}
		);
		if (clock) {
			this.clock = clock;
			const run = this._run.bind(this);
			// each run, parked slices included, starts from the platform's clock
			this._run = (code) => {
				clock.resync();
				return run(code);
			};
		}
	}
}

/**
 * A memory for a boot with nothing to reuse, or undefined when the loaded binary defines its own.
 */
function newInterpreterMemory(
	seam: PhpSeam,
	pages = 0,
	exact = false,
	beside = false
): WebAssembly.Memory | undefined {
	let imports: WebAssembly.ModuleImportDescriptor[] = [];
	try {
		imports = WebAssembly.Module.imports(seam.module);
	} catch {
		// a stub binary in a spec has no import table; it defines nothing and imports nothing
	}
	return imports.some((i) => i.kind === 'memory')
		? newMemory(
				{
					...INTERPRETER_MEMORY,
					// an extent image runs in exactly its pages, which may be fewer than a plain boot
					initial: exact ? pages : Math.max(INTERPRETER_MEMORY.initial, pages)
				},
				beside
			)
		: undefined;
}

/** the cold half of `ensurePhp`; only it and its own reboot call this */
export async function bootPhp(
	site: SitePhpDurableObject,
	opts: { skipRestore?: boolean; skipReason?: string; memoryPages?: number },
	seam: PhpSeam
): Promise<PhpInstance> {
	assertSessionFree(seam.elastic);
	if (seam.elastic) seam.elastic.bound = true;
	// the callers of this boot, read while the stack still shows them
	const stack = keelTraceOn(site.env) ? new Error().stack : undefined;
	const caller = stack
		?.split('\n')
		.slice(2, 8)
		.map((line) => line.trim());
	// before any state moves, so a CMS with no boot leaves the object as it was
	const bootTree = treeBootFor((site.env as { CMS?: string } | undefined)?.CMS);
	site.encounters = recordEncounter(site.encounters, 'cold');
	site.coldsSinceFlush = (site.coldsSinceFlush ?? 0) + 1;
	// a restored boot that was killed before its first run ended boots plain once
	const skipRestore = opts.skipRestore === true || restoreKilled(site);
	const pagedImage = seam.elastic?.image;
	let plan: BootImagePlan = pagedImage
		? { reason: pagedImage.reason }
		: skipRestore
			? skippedPlan(opts.skipReason)
			: await planBootImage(site);
	// the heap a drop left behind, if any, so this boot never holds a second one beside it
	// a boot asked for exact pages (a continuation restore, the bake's second pass) takes a spare
	// that is that size or smaller, so the new memory never sits beside one of its own size
	// an arena is the isolate's whole memory, so no spare is taken and no second one made beside it
	const planner = seam.elastic || !plannerOn(site.env) ? undefined : loadedWeightsOf(site);
	// the arena has one owner: a boot asks for it, and is denied when another object still holds it
	const wanted = seam.elastic
		? undefined
		: (currentArenaBytes() ??
			arenaBytesOf(site.env) ??
			planner?.plannedBytes(site.growthRoute) ??
			(String(site.env?.KEEL_ONE_MEMORY ?? '') === '1' ? 104 * 1_048_576 : undefined));
	const grant =
		wanted === undefined
			? undefined
			: await acquireArenaWithin(
					wanted,
					site.ctx.id.toString(),
					{
						initialBytes: initialBytesOf(site.env, wanted),
						watermarkBytes: watermarkBytesOf(site.env, wanted),
						route: () => site.growthRoute,
						onCross: (mib, route) => {
							if (route !== undefined) planner?.note(route, mib, true);
						},
						drop: () => dropIfIdle(site)
					},
					ARENA_WAIT_MS
				);
	const arena = grant && 'memory' in grant ? wanted : undefined;
	const denied = grant !== undefined && 'denied' in grant;
	if (denied && String(site.env?.KEEL_ONE_MEMORY ?? '') === '1') throw new ArenaBusy();
	noteGrant(site, arena);
	const spare =
		seam.elastic || arena !== undefined
			? undefined
			: takeSpareMemory(opts.memoryPages || undefined);
	if (spare) {
		site.heapsReused = (site.heapsReused ?? 0) + 1;
		site.lastReuse = { at: site.nowMs(), bytes: spare.buffer.byteLength };
	}
	const exactPages = opts.memoryPages ?? (plan.index?.extent ? planPages(plan) : 0);
	// an arena cannot grow, so an image larger than it is refused before any byte lands
	if (arena !== undefined && plan.index && planPages(plan) * 65_536 > arena)
		plan = { reason: 'the image is larger than the arena' };
	// a denied boot runs as if the arena were unset, beside the arena another object holds
	const memory =
		seam.elastic?.memory ??
		(grant && 'memory' in grant
			? grant.memory
			: (spare ??
				newInterpreterMemory(seam, exactPages || planPages(plan), exactPages > 0, denied)));
	if (plan.index && !memory) plan = { reason: 'the binary defines its own memory' };
	// the image's heap is larger than the boot memory once the bake's render has grown it
	// a continuation restore is sized here too, before instantiation: the glue binds its heap views to the
	// buffer it sees at init, and a grow after that (loadByBatch) leaves every view on the detached buffer,
	// so fd_write can neither read its bytes nor report a count and libc's write loop spins (follow-up 5)
	const wantPages = Math.max(planPages(plan), opts.memoryPages ?? 0);
	const missing = memory ? wantPages - memory.buffer.byteLength / 65_536 : 0;
	if (memory && missing > 0) memory.grow(missing);
	// an uncollected interpreter still counts toward the isolate's 128 MiB while this one grows
	const resident = isolateResidency();
	site.traceMemory('boot');
	keelTrace(site, 'boot-begin', {
		paged: seam.elastic !== undefined,
		memoryBytes: memory?.buffer.byteLength ?? null,
		caller
	});
	if (resident.interpreters > 0) {
		site.bootBesideResident = { at: site.nowMs(), ...resident };
		console.warn(JSON.stringify({ cfw: 'boot-beside-resident', ...resident }));
	}

	const t0 = Date.now();
	// every closure installed below goes through `self`, so an adopting instance can take them
	// over
	const owner = { current: site as SitePhpDurableObject };
	site.phpOwner = owner;
	const self = forwardTo(owner);
	let instantiated: WebAssembly.Memory | undefined;
	const php = new PhpStatic(
		seam,
		(seam.elastic?.moduleArgs ?? {}) as PhpRuntimeArgs,
		site.bootDiag,
		opcacheMode(site.env?.OPCACHE_MODE),
		memory,
		(held) => (instantiated = held),
		clockFor(site.env)
	);
	// php-wasm does not type its output buffers, and packing needs them
	const { buffers } = php as unknown as {
		buffers: { stdout: PhpOutputBuffer; stderr: PhpOutputBuffer };
	};
	packOutput(site.env, buffers);
	// braced on purpose: a brace-less arrow returns `push`'s length and workerd warns on every
	// event
	php.addEventListener('output', (e) => {
		self.out.push(...([] as string[]).concat((e as PhpOutputEvent).detail ?? []));
	});
	php.addEventListener('error', (e) => {
		self.out.push(...([] as string[]).concat((e as PhpOutputEvent).detail ?? []));
	});
	// the one cast: php-wasm resolves site as a loosely-typed Module, and SiteBinary names
	// both the FS surface the mounts drive and the cfw* members installed just below
	const binary = (await php.binary) as unknown as SiteBinary;
	keelTrace(site, 'boot-compiled', {
		paged: seam.elastic !== undefined,
		memoryBytes: memory?.buffer.byteLength ?? null,
		ms: Date.now() - t0,
		caller
	});
	// what a drop hands to the next boot; see `keepSpareMemory()`
	if (memory) binary.wasmMemory = memory;
	const tCompiled = Date.now();

	// the bridge the driver reaches through vrzno_env(); inherited from
	// SiteDurableObject so exec/txn semantics are the verified ones
	site.installBridge.call(self, binary as unknown as Record<string, unknown>);
	// whether this binary can suspend, read by drupflare's service provider; `FetchHandler`
	// needs Asyncify or JSPI (shipping has neither), so `ParkFetchHandler` answers HTTP instead
	binary.cfwCanSuspend =
		typeof shimGlobals.Asyncify === 'object' && shimGlobals.Asyncify.__cfwStub !== true;

	binary.cfwStats = () =>
		JSON.stringify({
			queryCount: self.queryCount,
			databaseSize: Number(self.sql.databaseSize),
			// what a progressive batch reads between operations, since memory_get_usage() is 0
			oversized: self.oversized()
		});
	// what the Worker knows (pool, meters, fill queue), handed to Drupal so it can be displayed
	binary.cfwServeStats = () => JSON.stringify(self.serveStatsSync());
	site.installCapabilities.call(self, binary);
	// installed for every CMS: nothing calls it from Drupal, and the tallies list it by name
	const mysql = installTagBridge(self, binary, installMysqlBridge(self, binary));
	// no PHP side calls it yet: the native pgsql driver is a later lane
	installPgBridge(self, binary);
	// ext-zlib over fflate, masked (a sync deflate is a long JS frame); installed even where
	// zlib exists (the PHP half then defines nothing)
	installZlib(binary as unknown as Record<string, unknown>, withMask);
	installBrotli(binary as unknown as Record<string, unknown>, withMask);
	installZstd(binary as unknown as Record<string, unknown>, withMask);
	// RSA/ECDSA over node:crypto, which is synchronous in workerd, so an ordinary masked bridge
	installSign(binary as unknown as Record<string, unknown>, withMask);
	installArgon2(binary as unknown as Record<string, unknown>, withMask);
	installBcrypt(binary as unknown as Record<string, unknown>, withMask);
	// the whole ext-sodium API over noble and blakejs; no build has the extension
	installSodium(binary as unknown as Record<string, unknown>, withMask);
	// not probed here: the park probe runs PHP, which cannot execute yet at this point of the
	// boot (see {@link parkState})
	site.parkInstall = undefined;
	// close old sockets here, not in `dropInterpreter()` (most drops assign `php = undefined`
	// directly); their tokens died with the old `$GLOBALS`
	void site.parkSockets?.closeAll();
	site.parkSockets = undefined;
	// read by `ParkFetchHandler::available()`; gated on the traps' switch, else a
	// `cfwpark+fetch://` target reaches the real `stream_socket_client` (reasoned, unmeasured)
	(binary as unknown as Record<string, unknown>)['cfwParkFetch'] =
		SHIPPED_CAPABILITIES.blockingOutbound && parkEnabled(site.env);
	// same flag for SQL plus a reachable backend: a yield the host will not answer is a hang
	// (no local database to fall back to)
	(binary as unknown as Record<string, unknown>)['cfwParkImage'] =
		SHIPPED_CAPABILITIES.blockingOutbound && parkEnabled(site.env);
	(binary as unknown as Record<string, unknown>)['cfwSqlPark'] =
		SHIPPED_CAPABILITIES.blockingOutbound &&
		parkEnabled(site.env) &&
		backendNeedsPark(selectBackend(site.env as unknown as BackendEnv));
	// outside the SQL bridges and inside the tally; a no-op unless `WEFT_RECORD_HOST` is set
	recordHostCalls(binary as unknown as Record<string, unknown>, site.hostTape, 'site');
	// last, after every installer (an earlier wrapper is overwritten and the tally reads 0)
	site.crossings = emptyCrossings();
	site.crossings.bytes = { in: 0, out: 0, maxIn: 0, maxOut: 0, maxName: '' };
	site.crossingNames = wrapCrossings(
		binary as unknown as Record<string, unknown>,
		site.crossings
	);
	// outside the tally (a refused call is not a crossing), and last so an installer cannot
	// overwrite the guard
	site.replicaGuard = site.isReplica()
		? enforceReadOnly(
				binary as unknown as Record<string, unknown>,
				(refusal) => {
					self.replicaRefusals.push(refusal);
					self.replicaRefusalsTotal += 1;
					if (self.replicaRefusals.length > 20) self.replicaRefusals.shift();
				},
				// a pool lane forwards its writes; a var-configured replica has no primary and
				// keeps refusing
				site.isPoolLane() && writeForwardEnabled(site.env)
					? (statements, payload) => self.collectForward(statements, payload)
					: undefined
			)
		: undefined;
	// before any PHP runs: a handle minted before the pin cannot be pinned retroactively
	site.pinHandles(binary);

	const tTree = Date.now();
	await bootTree(site, binary);
	const mount = site.mountInfo;
	keelTrace(site, 'boot-mounted', {
		installMs: tTree - tCompiled,
		treeMs: Date.now() - tTree,
		fetchMs: mount?.fetchMs ?? null,
		nodeMs: mount && 'nodeMs' in mount ? mount.nodeMs : null
	});
	const tMounted = Date.now();

	site.php = { php, binary, out: site.out, mysql };
	if (seam.elastic) markPagedInterpreter(site.php);
	// after startup, so a cap below the boot's own needs cannot refuse the interpreter itself
	if (!seam.elastic) {
		installGrowthCap(binary, memory ?? instantiated, undefined, (info) =>
			noteGrowthRefusal(self, info)
		);
		syncGrowthCap(site);
	}
	site.phpBootedAt = site.nowMs();
	site.bootMs = Date.now() - t0;
	site.bootLinear = site.heapNow();
	site.rebuildBoot = site.containerMissing();

	// the published boot image goes first: it is the same restore from another source, shared by
	// every site whose context equals the bake's
	site.bootImage = { used: false, reason: plan.reason };
	if (bootImageBakeEnabled(site.env) && !skipRestore)
		site.bootImageBaseline = site.heapBytes(binary)?.slice();
	if (plan.index && plan.variant) {
		const restored = await restoreBootImage(
			site,
			binary,
			plan.index,
			plan.variant,
			plan.reset === true
		);
		site.bootImage = { used: restored.restored === true, reason: plan.reason, ...restored };
		site.bootImageTally = tallyBootImage(site.bootImageTally, {
			used: site.bootImage.used === true,
			planned: true,
			reason: String(site.bootImage.reason),
			// a restore that never reached the asset store carries no read counts
			reads:
				typeof restored.restoreFetchMs === 'number'
					? (restored as BootRestoreReads)
					: undefined
		});
		if (restored.dirty === true) {
			// bytes landed: the heap has the right length and wrong contents, so boot again plain
			const refused = site.bootImage;
			site.php = undefined;
			const fresh = await bootPhp(
				site,
				{ skipRestore: true, skipReason: 'after a refused image restore' },
				seam
			);
			site.bootImage = { ...refused, used: false, rebooted: true };
			return fresh;
		}
	} else if (!skipRestore) {
		site.bootImageTally = tallyBootImage(site.bootImageTally, {
			used: false,
			planned: false,
			reason: plan.reason
		});
	}

	// the paged image restores where the native one does: after the mount, bridge and capabilities
	if (pagedImage && !skipRestore) {
		const paged = restorePagedBoot(site, pagedImage);
		site.bootImage = { ...site.bootImage, used: paged.restored, reason: paged.reason };
	}
	// restore a stored heap matching this pack after the mount, bridge and capabilities
	// (the heap holds vrzno handles by index into what they populate)
	let heapRestored = false;
	if (site.bootImage.used !== true && heapSnapshotEnabled(site.env) && !skipRestore) {
		try {
			site.heapRestore = await site.tryRestoreHeap(binary, {
				maxChunks: heapRestoreChunkBudget(site.env)
			});
			heapRestored = site.heapRestore?.restored === true;
		} catch (e) {
			// a refusal is a boot, not an outage: fall through to the normal path
			site.heapRestoreCursor = undefined;
			// unless bytes already landed: a refusal on chunk 0 leaves the pack's heap,
			// one on chunk N has applied N chunks (right length, wrong bytes)
			const dirty = e instanceof HeapChunkDigestError && e.bytesWritten > 0;
			site.heapRestore = {
				restored: false,
				reason: errorMessage(e),
				...(dirty ? { discardedHeap: true, dirtyBytes: e.bytesWritten } : {})
			};
			if (dirty) {
				// drop the poisoned instance and boot from the pack (`skipRestore` stops a
				// retry refusing the same chunk)
				site.php = undefined;
				// directly: through `ensurePhp()` this would wait on the boot it is part of
				const fresh = await bootPhp(
					site,
					{ skipRestore: true, skipReason: 'after a refused heap restore' },
					seam
				);
				site.heapRestore.rebooted = true;
				return fresh;
			}
		}
		// the restore did not finish: the binary and mount survive to the next firing, and
		// the cursor keeps the object unservable meanwhile
		if (site.heapRestoreCursor) {
			await site.setAlarmAt(site.nowMs() + 1, true);
			throw new HeapRestoreIncomplete(site.heapRestoreCursor);
		}
		if (site.heapRestore?.restored === true && site.heapRestore.shape === 'hot') {
			const rekeyed = await rekeyHotRestore(site);
			if (rekeyed.error !== undefined) {
				// the heap is overwritten, so boot from the pack as the dirty path does
				site.php = undefined;
				site.heapRestore = {
					restored: false,
					reason: `rekey after a hot restore: ${rekeyed.error}`,
					discardedHeap: true
				};
				const fresh = await bootPhp(
					site,
					{ skipRestore: true, skipReason: 'after a refused hot rekey' },
					seam
				);
				return fresh;
			}
			site.heapRestore = { ...site.heapRestore, rekeySteps: rekeyed.steps };
		}
	}

	// pw_encode()/pw_decode() must precede the driver's client; the mb_* wrappers must
	// precede Symfony's polyfill bootstrap (its function_exists() guards would win)
	// first, because every fragment below asks extension_loaded() and the built-in is disabled
	// the first PHP run on a restored image is the one a kill can leave a mark for
	const restoredImage = site.bootImage.used === true || heapRestored;
	if (restoredImage) await markRestore(site);
	await site.run(`<?php ${EXTENSIONS_FIX}`);
	await site.run(`<?php ${PHP_CODEC}`);
	await site.run(`<?php ${MB_FIX}`);
	// same window as MB_FIX: polyfill-iconv's bootstrap must find the name taken (its
	// iconv_strrpos() is wrong at index 0)
	await site.run(`<?php ${ICONV_FIX}`);
	// gz* must exist before AssetDumper runs in a render; inert where the extension exists
	await site.run(`<?php ${ZLIB_FIX}`);
	// ext-brotli and ext-zstd over node:zlib; declared only where the extension is absent
	await site.run(`<?php ${BROTLI_FIX}`);
	await site.run(`<?php ${ZSTD_FIX}`);
	// curl_* must exist before an SDK constructs its own transport (the shim class resolves
	// on first call; no autoloader yet)
	await site.run(`<?php ${CURL_FIX}`);
	// openssl_sign/openssl_verify for firebase/php-jwt and the Google auth client; inert
	// with the real extension
	await site.run(`<?php ${OPENSSL_FIX}`);
	await site.run(`<?php ${ARGON2_FIX}`);
	await site.run(`<?php ${BCRYPT_FIX}`);
	// the sodium_* functions, needed before a content-addressed store's first write
	await site.run(`<?php ${SODIUM_FIX}`);
	// XMLWriter must exist before a module class extends it (compile time, hence a class and
	// not a shim set)
	await site.run(`<?php ${XMLWRITER_FIX}`);
	// ZipArchive, finfo, Transliterator and exif, plus the degraded sleep, exec and gd names
	await site.run(`<?php ${STANDIN_FIX}`);
	// the mysqli classes are class_alias()ed, so they follow the autoloader the stand-ins register
	await site.run(`<?php ${MYSQLI_FIX}`);
	keelTrace(site, 'boot-shimmed', { shimMs: Date.now() - tMounted });
	site.restoreProbe = restoredImage;
	return site.php;
}
