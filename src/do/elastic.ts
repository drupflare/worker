import { DerivedPageStore } from '../elastic/derived-store';
import { EpochPageStore } from '../elastic/epoch-store';
import { glueArgs } from '../elastic/glue';
import { PACKED_TABLE, PackedPageStore, SpillBudgetSpent } from '../elastic/packed-store';
import { pageCodecFrom } from '../elastic/page-codec';
import {
	LogicalHeap,
	Pager,
	physicalPagesFor,
	type Layout,
	type PageStore
} from '../elastic/pager';
import { SpacePageStore, type SpaceHost } from '../elastic/space-store';
import type { StreamPages } from '../elastic/stream-pages';
import { SqlBlockSpill, TieredPageStore, type SqlLike } from '../elastic/tiered-store';
import type { SiteEnv } from '../env';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import {
	acquireArena,
	ArenaBusy,
	arenaBytesOf,
	currentArenaBytes,
	initialBytesOf,
	newMemory,
	releaseArena,
	watermarkBytesOf
} from './arena';
import { GrowthRefused } from './growth/cap';
import { framesFor, limitModelOf, MIN_FRAMES } from './growth/frames';
import { setGrowthVerdict } from './growth/log';
import { effectsSince } from './growth/retry';
import { inlineSlicesOn, InlineSlicesStopped, runSlicedInline } from './heavy-routes';
import { isolateResidency, markFixedMemory, takeSpareMemory } from './isolate';
import { keelStats } from './keel-stats';
import { keelTrace } from './keel-trace';
import { RERUN_MARKS_KEY } from './keys';
import { STREAM_OP } from './paged-cut';
import { pagedImageFor, primePagedImage } from './paged-image-boot';
import { dropIfIdle } from './recycle';
import { epochPoolBytes, pagedGcOff } from './slice-budget';
import { leaseHeld } from './slice-lease';
import { continuationOpen } from './stepper';

const MIB = 1_048_576;
const PAGE = 65_536;

/** the translated interpreter and where it sits in memory, as the build wrote them */
export interface ElasticArm {
	/** the glue, patched to read a logical heap */
	factory: unknown;
	/** the translated module, compiled by the platform */
	module: WebAssembly.Module;
	/** `php8.5.elastic-call.json`, whose open frame run ends in null */
	layout: {
		tableBase: number;
		/** set only when the module imports `folio.slow_w` */
		writeTableBase?: number;
		identity: [number, number][];
		heapStart: number;
		frameRuns: [number, number | null][];
		moduleBytes: number;
		moduleSha256: string;
		sourceSha256: string;
	};
}

export { MIN_FRAMES } from './growth/frames';

/** the most logical memory a paged guest may grow to unless `ELASTIC_CAP_MIB` says otherwise */
export const DEFAULT_CAP_MIB = 3072;

/** spill rows one slice may write unless `ELASTIC_SPILL_ROWS` says otherwise; each is a billed write */
export const DEFAULT_SPILL_ROWS = 50_000;

/** the tiered store's pool in MiB when `ELASTIC_STORE` names none */
export const DEFAULT_POOL_MIB = 8;

/** the packed store's write-behind pool in MiB when `ELASTIC_STORE=packed` names none */
export const DEFAULT_PACKED_POOL_MIB = 6;

/** the scratch table the tiered store spills into; dropped when a session ends */
export const SPILL_TABLE = 'cfw_pager_blocks';

/** what the `ELASTIC_*` vars ask for */
export interface ElasticConfig {
	/** frames the pager keeps resident, 64 KiB each */
	frames: number;
	/** `tiered` keeps `poolBytes` of evicted pages in the isolate and spills the rest to rows; `packed` writes groups of eight pages per row */
	store:
		| { kind: 'tiered'; poolBytes: number }
		| { kind: 'packed'; poolBytes: number }
		| { kind: 'derived' };
	/** the logical size past which the guest's grow is refused */
	capBytes: number;
	/** spill rows one slice may write before it stops with {@link SpillBudgetSpent} */
	spillRows: number;
}

export { SpillBudgetSpent };

/** thrown at boot when a write table is named for a module that cannot mark its stores dirty */
export class WriteTableUnsupported extends Error {
	constructor(readonly reason: string) {
		super(`elastic: ${reason}`);
		this.name = 'WriteTableUnsupported';
	}
}

/** refuses a write table unless the module imports `folio.slow_w`; without it stores drop silently */
export function checkWriteTable(
	imports: { module: string; name: string }[],
	layout: { writeTableBase?: number }
) {
	if (layout.writeTableBase === undefined) return;
	if (!imports.some((i) => i.module === 'folio' && i.name === 'slow_w'))
		throw new WriteTableUnsupported(
			'writeTableBase is set but the module imports no folio.slow_w, so its stores never mark a page dirty'
		);
}

/** the positive integer a var holds, or undefined */
function whole(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * What `ELASTIC_FRAMES`, `ELASTIC_ARM`, `ELASTIC_STORE`, `ELASTIC_CAP_MIB` and `ELASTIC_SPILL_ROWS`
 * ask for, or undefined when paging is off: no frame count and no model, a count under
 * {@link MIN_FRAMES}, an arm other than `call` or a store that does not parse.
 */
export function elasticConfig(env: SiteEnv | undefined): ElasticConfig | undefined {
	const asked = whole(env?.ELASTIC_FRAMES);
	const model = limitModelOf(env);
	let frames = model === undefined ? asked : framesFor(model);
	if (frames === undefined || frames < MIN_FRAMES) return undefined;
	if (model !== undefined && asked !== undefined && asked >= MIN_FRAMES)
		frames = Math.min(frames, asked);
	if (env?.ELASTIC_ARM !== undefined && String(env.ELASTIC_ARM) !== 'call') return undefined;
	const [kind, size] = String(env?.ELASTIC_STORE ?? 'tiered').split(':');
	let store: ElasticConfig['store'];
	if (kind === 'derived' && size === undefined) store = { kind };
	else if (kind === 'tiered' || kind === 'packed') {
		const pool =
			size === undefined
				? kind === 'tiered'
					? DEFAULT_POOL_MIB
					: DEFAULT_PACKED_POOL_MIB
				: whole(size);
		if (pool === undefined) return undefined;
		store = { kind, poolBytes: pool * MIB };
	} else return undefined;
	return {
		frames,
		store,
		capBytes: (whole(env?.ELASTIC_CAP_MIB) ?? DEFAULT_CAP_MIB) * MIB,
		spillRows: whole(env?.ELASTIC_SPILL_ROWS) ?? DEFAULT_SPILL_ROWS
	};
}

/** whether this bundle carries the paged interpreter */
export function elasticAvailable(site: SitePhpDurableObject): boolean {
	return site.elasticArm !== undefined;
}

/** a live paged interpreter's parts, which a cut and a restore reach */
export interface PagedSession {
	/** what the session was built with */
	config: ElasticConfig;
	/** the arm it runs */
	arm: ElasticArm;
	/** the pager over the memory */
	pager: Pager;
	/** the logical heap the glue reads */
	heap: LogicalHeap;
	/** where evicted pages go */
	store: PageStore;
	/** the physical memory */
	memory: WebAssembly.Memory;
	/** grows the guest asked for and the cap refused */
	refusals: { from: number; to: number; cap: number }[];
	/** the tiered store's spill, when there is one */
	spill?: SqlBlockSpill;
	/** where a streaming cut's evictions and rows go; absent unless the session streams */
	epochStore?: StreamPages;
	/** the pager, store and isolate readings as they stand */
	report(extra?: Record<string, unknown>): Record<string, unknown>;
	/** drops the interpreter, restores the shipped seam and removes the scratch table */
	end(extra?: Record<string, unknown>): void;
}

/**
 * Builds the pager and points the site's next boot at the translated interpreter over it.
 *
 * The resident interpreter is dropped first: a translated boot beside a native heap is how the
 * first deployed elastic runs ended. The caller boots with `site.ensurePhp({ skipRestore: true })`
 * and calls {@link PagedSession.end} when the slice is over, or the next boot is still translated.
 */
export function startPaged(
	site: SitePhpDurableObject,
	config: ElasticConfig,
	arm: ElasticArm | undefined = site.elasticArm,
	options?: {
		stream?: { committedEpoch: number; space?: true };
		escalated?: true;
		/** honour `KEEL_PIN_MIB`; only a render asks, since a cut of a pinned range saves all of it */
		pinned?: boolean;
	}
): PagedSession {
	if (!arm) throw new Error('this bundle carries no paged interpreter');
	checkWriteTable(WebAssembly.Module.imports(arm.module), arm.layout);
	site.dropInterpreter();
	const pinMiB = options?.pinned ? Number(site.env.KEEL_PIN_MIB ?? 0) : 0;
	const layout = pinnedLayout(
		{
			tableBase: arm.layout.tableBase,
			writeTableBase: arm.layout.writeTableBase,
			identity: arm.layout.identity,
			heapStart: arm.layout.heapStart,
			frameRuns: arm.layout.frameRuns.map(([lo, hi]) => [lo, hi ?? Infinity])
		},
		pinMiB
	);
	// a pinned range is the layout's own memory, which the capped shared arena cannot hold
	const pin = layout.identity.length === 1 ? layout.identity[0]![1] * PAGE : undefined;
	const framesAsked = config.frames;
	const physical = physicalPagesFor(layout, config.frames);
	const shared = pin === undefined && String(site.env?.KEEL_ONE_MEMORY ?? '') === '1';
	keelTrace(site, 'paged-start', {
		frames: config.frames,
		physicalBytes: physical * PAGE,
		shared,
		arenaBytes: currentArenaBytes() ?? null,
		stream: options?.stream !== undefined
	});
	let memory: WebAssembly.Memory;
	if (shared) {
		const bytes = currentArenaBytes() ?? arenaBytesOf(site.env) ?? 104 * MIB;
		if (bytes > 104 * MIB || physical * PAGE > Math.min(bytes, 104 * MIB)) {
			keelStats.memoryOverCap += 1;
			throw new RangeError('paged interpreter exceeds the arena');
		}
		const grant = acquireArena(bytes, site.ctx.id.toString(), {
			initialBytes: initialBytesOf(site.env, bytes),
			watermarkBytes: watermarkBytesOf(site.env, bytes),
			route: () => site.growthRoute,
			onCross: () => undefined,
			drop: () => dropIfIdle(site)
		});
		if ('denied' in grant) throw new ArenaBusy();
		memory = grant.memory;
		try {
			// P1 (follow-up 7): grow the shared arena to the paged size before the boot, so the frames
			// fill it; 800 frames sat in 58 MiB of a 104 MiB arena in run H
			// with the codec on, an overrun's retry takes the larger pool instead of the 104 MiB arena
			const retryArena =
				(site.keelOverran === true || options?.escalated === true) &&
				!pageCodecFrom(site.env);
			const target = Math.max(
				physical,
				Math.floor(
					Math.min(bytes, retryArena ? 104 * MIB : pagedArenaBytes(site.env)) / PAGE
				)
			);
			const missing = target - memory.buffer.byteLength / PAGE;
			if (missing > 0) memory.grow(missing);
			const top = memory.buffer.byteLength / (1 << (layout.pageShift ?? 16));
			const frames = layout.frameRuns.reduce(
				(n, [lo, hi]) => n + Math.max(0, Math.min(hi, top) - lo),
				0
			);
			config = { ...config, frames };
		} catch (error) {
			releaseArena(memory);
			throw error;
		}
	} else {
		// a dropped flat interpreter keeps its memory until V8 collects it; a new one beside it doubled linear memory (r12)
		const reused = takeSpareMemory();
		memory = reused ?? newMemory({ initial: physical, maximum: physical }, true);
		if (reused && memory.buffer.byteLength < physical * PAGE)
			memory.grow(physical - memory.buffer.byteLength / PAGE);
		markFixedMemory(memory);
	}
	try {
		keelStats.frames = config.frames;
		let spill: SqlBlockSpill | undefined;
		let store: PageStore;
		let epochStore: StreamPages | undefined;
		let epochPool = 0;
		if (options?.stream?.space) {
			const host = site.fragment as unknown as SpaceHost | undefined;
			if (!host?.space)
				throw new Error(
					'an open space chain needs DURABLEDB_FRAGMENT=1 and DURABLEDB_STORE=capsules'
				);
			epochStore = new SpacePageStore(host, {
				committedEpoch: options.stream.committedEpoch,
				rowBudget: config.spillRows,
				delta: String(site.env.KEEL_SPACE_DELTA ?? '') !== '0',
				shadow: String(site.env.KEEL_SPACE_SHADOW ?? '') === '1'
			});
			if (options.stream.committedEpoch === 0) epochStore.retire();
			store = epochStore;
		} else if (options?.stream) {
			epochPool = epochPoolBytes(
				site.env,
				config.store.kind === 'derived'
					? DEFAULT_PACKED_POOL_MIB * MIB
					: config.store.poolBytes,
				pageCodecFrom(site.env) !== undefined,
				site.keelOverran === true
			);
			epochStore = new EpochPageStore(site.sql as unknown as SqlLike, STREAM_OP, {
				poolBytes: epochPool,
				committedEpoch: options.stream.committedEpoch,
				rowBudget: config.spillRows,
				codec: pageCodecFrom(site.env)
			});
			store = epochStore;
		} else if (config.store.kind === 'tiered') {
			const sql = site.sql as unknown as SqlLike;
			spill = new SqlBlockSpill(sql, SPILL_TABLE);
			const put = spill.put.bind(spill);
			let written = 0;
			spill.put = (page, block) => {
				if (written >= config.spillRows) throw new SpillBudgetSpent(written);
				written++;
				put(page, block);
			};
			store = new TieredPageStore(spill, { poolBytes: config.store.poolBytes });
		} else if (config.store.kind === 'packed') {
			const packed = new PackedPageStore(site.sql as unknown as SqlLike, 'pager', {
				poolBytes: config.store.poolBytes,
				rowBudget: config.spillRows
			});
			packed.clear();
			store = packed;
		} else {
			store = new DerivedPageStore();
		}
		const pager = new Pager({
			memory,
			layout,
			frames: config.frames,
			store,
			logicalBytes: layout.heapStart * PAGE
		});
		const heap = new LogicalHeap(pager);
		keelTrace(site, 'paged-built', {
			physicalBytes: memory.buffer.byteLength,
			store: config.store.kind,
			frames: config.frames,
			poolBytes: epochStore
				? epochPool
				: config.store.kind === 'derived'
					? 0
					: config.store.poolBytes,
			overran: site.keelOverran === true
		});
		const refusals: PagedSession['refusals'] = [];
		site.seamOverride = {
			factory: arm.factory,
			module: arm.module,
			elastic: {
				memory,
				...(pin === undefined ? {} : { pin }),
				held: () => memory.buffer.byteLength + store.storedBytes,
				bound: false,
				gcOff: pagedGcOff(site.env),
				image: pagedImageFor(site, framesAsked, arm.layout, pager),
				moduleArgs: glueArgs(heap),
				imports: pager.imports as unknown as Record<string, Record<string, unknown>>,
				resize(requested: number) {
					const want = Math.ceil((requested >>> 0) / PAGE) * PAGE;
					// memory.size stays at the physical size, so a request below the logical size is a yes
					if (want <= pager.logicalBytes) return 1;
					if (want > config.capBytes) {
						refusals.push({ from: pager.logicalBytes, to: want, cap: config.capBytes });
						return 0;
					}
					pager.logicalBytes = want;
					return 1;
				}
			}
		};
		const session: PagedSession = {
			config,
			arm,
			pager,
			heap,
			store,
			memory,
			refusals,
			spill,
			epochStore,
			report(extra = {}) {
				const s = store as PageStore & Record<string, unknown>;
				return {
					frames: config.frames,
					physicalBytes: memory.buffer.byteLength,
					logicalBytes: pager.logicalBytes,
					peakLogicalMiB: +(pager.logicalBytes / MIB).toFixed(2),
					store: config.store.kind,
					storedBytes: store.storedBytes,
					storePeakBytes: s['peakBytes'],
					spillWrites: s['spillWrites'],
					spillReads: s['spillReads'],
					poolHits: s['poolHits'],
					spillRows: spill?.rows,
					pagerStats: { ...pager.stats },
					hardFaults: pager.stats.slow + pager.stats.wslow,
					residentFrames: pager.residentFrames(),
					refusals,
					moduleBytes: arm.layout.moduleBytes,
					isolateNow: site.isolateNow(),
					heapNow: site.heapNow(),
					residency: isolateResidency(),
					...(epochStore
						? {
								epoch: {
									pending: epochStore.pendingEpoch,
									pagesWritten: epochStore.pagesWritten,
									rowsWritten: epochStore.rowsWritten,
									peakBytes: epochStore.peakBytes
								}
							}
						: {}),
					...extra
				};
			},
			end(extra) {
				try {
					keelTrace(site, 'paged-end-begin', { physicalBytes: memory.buffer.byteLength });
					site.lastElastic = session.report(extra);
					if (spill) site.sql.exec(`DROP TABLE IF EXISTS ${SPILL_TABLE}`);
					if (config.store.kind === 'packed')
						site.sql.exec(`DROP TABLE IF EXISTS ${PACKED_TABLE}`);
				} finally {
					const resident = site.php?.binary as { wasmMemory?: unknown } | undefined;
					if (resident) resident.wasmMemory = undefined;
					try {
						site.dropInterpreter();
					} finally {
						site.seamOverride = undefined;
						if (shared) releaseArena(memory);
						keelTrace(site, 'paged-end-done');
					}
				}
			}
		};
		return session;
	} catch (error) {
		site.seamOverride = undefined;
		if (shared) releaseArena(memory);
		throw error;
	}
}

/** the serve path's retry counters, which `/serve-stats` reports */
export interface ServeRetryTally {
	/** refused renders re-run on the paged interpreter */
	retried: number;
	/** re-runs that failed, after which the original refusal was answered */
	failed: number;
	/** refusals that were not re-run, by class; `trigger-off` is not counted */
	refused: Partial<Record<RefusalClass, number>>;
	/** the last failed re-run and its error */
	lastFailure?: { at: number; error: string };
	/** reruns an earlier isolate started and never finished, found by their in-flight mark */
	killed?: number;
}

/** why a refused serve render is not re-run paged; each name is what `/serve-stats` reports */
export type RefusalClass =
	| 'trigger-off'
	| 'no-paged-arm'
	| 'no-paged-config'
	| 'already-paged'
	| 'slice-running'
	| 'job-open'
	| 'killed-before'
	| 'not-rolled-back'
	| 'effects-some'
	| 'effects-unknown';

/** what {@link refusalDecision} reads, built from the object and the refusal alone */
export interface RefusalFacts {
	/** the value of `ELASTIC_TRIGGER`; only `refusal` re-runs on the serve path */
	trigger: 'off' | 'refusal' | 'always';
	/** the bundle carries the translated interpreter */
	arm: boolean;
	/** `ELASTIC_FRAMES` and the rest parse to a paged configuration */
	config: boolean;
	/** a paged session is already active for this request */
	alreadyPaged: boolean;
	/** a stepped-job slice holds the object's interpreter, which a rerun would replace */
	sliceRunning?: boolean;
	/**
	 * a stepped job is cut and waiting for its next slice. Between slices nothing holds the
	 * interpreter, so a rerun would start a second paged session beside the job's next one, and two
	 * arenas in one isolate were killed for memory on the cache-clear POST
	 */
	jobOpen?: boolean;
	/** the last rerun of this path never finished and its cooldown has not ended */
	killedBefore?: boolean;
	/** the refused run's slice transaction undid its writes */
	rolledBack: boolean;
	/** what left the object during the refused run, from the effects ledger */
	effects: 'none' | 'some' | 'unknown';
}

/**
 * Whether a refused serve render is re-run on the paged interpreter, or the class it is refused under.
 *
 * A rolled-back run with no effect capability called leaves nothing the re-run would repeat: its SQL
 * went back with the slice transaction, and nothing outbound was sent. Every other fact refuses by
 * name. Option (a), the watermark park with a native cut, replaces this function.
 */
export function refusalDecision(
	facts: RefusalFacts
): { retry: true } | { retry: false; refused: RefusalClass } {
	if (facts.trigger !== 'refusal') return { retry: false, refused: 'trigger-off' };
	if (!facts.arm) return { retry: false, refused: 'no-paged-arm' };
	if (!facts.config) return { retry: false, refused: 'no-paged-config' };
	if (facts.alreadyPaged) return { retry: false, refused: 'already-paged' };
	if (facts.sliceRunning) return { retry: false, refused: 'slice-running' };
	if (facts.jobOpen) return { retry: false, refused: 'job-open' };
	if (facts.killedBefore) return { retry: false, refused: 'killed-before' };
	if (!facts.rolledBack) return { retry: false, refused: 'not-rolled-back' };
	if (facts.effects === 'some') return { retry: false, refused: 'effects-some' };
	if (facts.effects === 'unknown') return { retry: false, refused: 'effects-unknown' };
	return { retry: true };
}

/** how long a path stays refused after a rerun of it never finished, in ms; `KEEL_RERUN_COOLDOWN_MS` overrides it */
export const DEFAULT_RERUN_COOLDOWN_MS = 600_000;

const MAX_BLOCKED_PATHS = 16;

/** whether the serve-path rerun marks itself in storage and refuses a path whose last rerun was killed; off unless `KEEL_RERUN_GUARD=1` */
export function rerunGuardOn(env: SiteEnv | undefined): boolean {
	return String(env?.KEEL_RERUN_GUARD ?? '') === '1';
}

/** the cooldown a killed rerun puts on its path, in ms */
export function rerunCooldownMs(env: SiteEnv | undefined): number {
	const n = Number(env?.KEEL_RERUN_COOLDOWN_MS);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RERUN_COOLDOWN_MS;
}

/** what the rerun guard keeps in `cfw_meta` */
export interface RerunMarks {
	/** the rerun that began and has not ended; one that outlives its isolate was killed */
	inflight?: { path: string; at: number };
	/** each blocked path and the time its refusal ends */
	blocked: Record<string, number>;
}

/** parses the stored marks; anything unreadable is empty */
export function readRerunMarks(raw: string | null): RerunMarks {
	const empty: RerunMarks = { blocked: {} };
	if (raw === null) return empty;
	try {
		const v = JSON.parse(raw) as Partial<RerunMarks> | null;
		const blocked: Record<string, number> = {};
		for (const [path, until] of Object.entries(v?.blocked ?? {})) {
			if (typeof until === 'number' && Number.isFinite(until)) blocked[path] = until;
		}
		const inflight = v?.inflight;
		return typeof inflight?.path === 'string' && typeof inflight.at === 'number'
			? { inflight: { path: inflight.path, at: inflight.at }, blocked }
			: { blocked };
	} catch {
		return empty;
	}
}

/**
 * Turns an in-flight mark no live rerun owns into a blocked path, and drops blocks that have ended.
 *
 * An isolate that is killed mid-rerun never reaches the rerun's `finally`, so its mark is still in
 * storage when the next refusal looks; `live` says whether this isolate holds a rerun of its own.
 */
export function settleRerunMarks(
	marks: RerunMarks,
	now: number,
	cooldownMs: number,
	live: boolean
): { marks: RerunMarks; killed?: string } {
	const blocked: Record<string, number> = {};
	for (const [path, until] of Object.entries(marks.blocked))
		if (until > now) blocked[path] = until;
	let killed: string | undefined;
	let inflight = marks.inflight;
	if (inflight && !live) {
		blocked[inflight.path] = now + cooldownMs;
		killed = inflight.path;
		inflight = undefined;
	}
	const kept = Object.entries(blocked)
		.sort((a, b) => b[1] - a[1])
		.slice(0, MAX_BLOCKED_PATHS);
	return {
		marks: { ...(inflight ? { inflight } : {}), blocked: Object.fromEntries(kept) },
		...(killed !== undefined ? { killed } : {})
	};
}

/** whether an error is the platform telling a rerun that its isolate was reset for memory */
function isIsolateReset(e: unknown): boolean {
	return /exceeded its memory limit/i.test(errorMessage(e));
}

/** drops the in-flight mark of a rerun that ended; a storage that is gone leaves it, and it then reads as killed */
function clearRerunInflight(site: SitePhpDurableObject): void {
	try {
		const marks = readRerunMarks(site.metaGet(RERUN_MARKS_KEY));
		if (marks.inflight === undefined) return;
		delete marks.inflight;
		site.metaSet(RERUN_MARKS_KEY, JSON.stringify(marks));
	} catch {
		// the mark stays, which is how the next refusal learns this rerun did not finish
	}
}

/**
 * Re-runs a render the governor refused on the paged interpreter, from the start, or throws the refusal.
 *
 * The refused run was rolled back and its interpreter dropped, so the re-run starts from the database
 * as it was before the request. A re-run that fails in any way throws the original refusal, which is
 * the answer the request gave before this path existed, and the paged session ends either way. The
 * render must be the fragment the refused run ran.
 *
 * A stepped-job slice that holds the interpreter is never replaced: the rerun would clear it under
 * the lease. With `KEEL_RERUN_GUARD=1` and a `path`, the rerun writes an in-flight mark and syncs it
 * before PHP runs. An isolate killed mid-rerun leaves the mark, and the next refusal of that path
 * within the cooldown is answered at once and not run again. Arm D repeated a 70 s rerun four times
 * in a row, each kill taking the object's other work with it.
 *
 * `untouched` is for a run that starts paged with no flat attempt before it: nothing has run, so the
 * effects ledger, which has no base until the interpreter boots, would answer unknown for a request
 * that has sent nothing.
 *
 * `program` is the PHP `render` runs. With `KEEL_INLINE_SLICES` on, the re-run is sliced from it
 * instead, and each slice opens its own paged session, so this function opens none in that case.
 */
export async function rerunPagedAfterRefusal<T>(
	site: SitePhpDurableObject,
	refusal: GrowthRefused,
	trigger: RefusalFacts['trigger'],
	render: () => Promise<T>,
	path?: string,
	untouched = false,
	program?: () => string
): Promise<T> {
	const config = elasticConfig(site.env);
	const key = rerunGuardOn(site.env) && path !== undefined ? path.slice(0, 200) : undefined;
	const tally = (site.serveRetry ??= { retried: 0, failed: 0, refused: {} });
	let killedBefore = false;
	if (key !== undefined) {
		const cooldownMs = rerunCooldownMs(site.env);
		const settled = settleRerunMarks(
			readRerunMarks(site.metaGet(RERUN_MARKS_KEY)),
			site.nowMs(),
			cooldownMs,
			site.rerunLive === true
		);
		if (settled.killed !== undefined) {
			tally.killed = (tally.killed ?? 0) + 1;
			keelTrace(site, 'rerun-killed', { path: settled.killed, cooldownMs });
		}
		site.metaSet(RERUN_MARKS_KEY, JSON.stringify(settled.marks));
		killedBefore = settled.marks.blocked[key] !== undefined;
	}
	// read before the paged boot, which is a second boot and makes the ledger answer unknown
	const verdict = refusalDecision({
		trigger,
		arm: site.elasticArm !== undefined,
		config: config !== undefined,
		alreadyPaged: site.seamOverride !== undefined || site.rerunLive === true,
		sliceRunning: leaseHeld(site),
		jobOpen: continuationOpen(site),
		killedBefore,
		rolledBack: refusal.rolledBack,
		effects: untouched ? 'none' : effectsSince(site, site.effectBase)
	});
	setGrowthVerdict(site.sql, refusal.logRow, verdict.retry ? 'retry' : verdict.refused);
	if (!verdict.retry || config === undefined) {
		if (!verdict.retry && verdict.refused !== 'trigger-off') {
			tally.refused[verdict.refused] = (tally.refused[verdict.refused] ?? 0) + 1;
		}
		throw refusal;
	}
	tally.retried += 1;
	keelTrace(site, 'rerun-start', {
		refusal: refusal.refusal ?? null,
		rolledBack: refusal.rolledBack,
		standIn: refusal.standIn
	});
	await primePagedImage(site);
	site.deferredInRender = 0;
	site.rerunLive = true;
	let reset = false;
	try {
		if (key !== undefined) {
			const marks = readRerunMarks(site.metaGet(RERUN_MARKS_KEY));
			marks.inflight = { path: key, at: site.nowMs() };
			site.metaSet(RERUN_MARKS_KEY, JSON.stringify(marks));
			await site.storage.sync();
		}
		const sliced = program !== undefined && inlineSlicesOn(site.env) ? program : undefined;
		let session = sliced ? undefined : startPaged(site, config);
		try {
			// a boot restores no native heap: the paged memory is a different layout
			if (!sliced) await site.ensurePhp({ skipRestore: true, skipReason: 'paged layout' });
			let value: T;
			try {
				value = sliced
					? ((await runSlicedInline(site, sliced(), config)) as T)
					: await render();
			} catch (e) {
				// nothing ran when the first slice could not be made, so the unsliced run is safe
				if (!(sliced && e instanceof InlineSlicesStopped && e.reason === 'unsliceable'))
					throw e;
				session = startPaged(site, config);
				await site.ensurePhp({ skipRestore: true, skipReason: 'paged layout' });
				value = await render();
			}
			const keys = typeof value === 'object' && value !== null ? Object.keys(value) : [];
			keelTrace(site, 'rerun-render', { keys: keys.slice(0, 12) });
			return value;
		} catch (e) {
			tally.failed += 1;
			reset = isIsolateReset(e);
			keelTrace(site, 'rerun-failed', { error: errorMessage(e) });
			tally.lastFailure = { at: site.nowMs(), error: errorMessage(e) };
			throw refusal;
		} finally {
			keelTrace(site, 'rerun-end');
			session?.end({ serveRetry: true });
		}
	} finally {
		site.rerunLive = false;
		// a reset isolate keeps its mark: the memory kill is the one the next refusal has to see
		if (key !== undefined && !reset) clearRerunInflight(site);
	}
}

/**
 * The layout with everything under `pinMiB` used directly and the frames above it. The heap below
 * the pin is never translated or evicted. A pin that would not reach the heap is ignored.
 */
export function pinnedLayout(layout: Layout, pinMiB: number): Layout {
	const pages = Math.floor((pinMiB * MIB) / PAGE);
	if (!(pages > layout.heapStart)) return layout;
	return { ...layout, identity: [[0, pages]], frameRuns: [[pages, Infinity]] };
}

/** P1: the paged lane's arena, `KEEL_PAGED_ARENA_MIB` (default 80 MiB, about 1,170 frames on the call arm) */
export function pagedArenaBytes(env: SiteEnv | undefined): number {
	const mib = Number(env?.KEEL_PAGED_ARENA_MIB ?? 80);
	return (Number.isFinite(mib) && mib >= 16 && mib <= 104 ? Math.floor(mib) : 80) * MIB;
}
