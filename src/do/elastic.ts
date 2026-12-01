import { DerivedPageStore } from '../elastic/derived-store';
import { glueArgs } from '../elastic/glue';
import {
	LogicalHeap,
	Pager,
	physicalPagesFor,
	type Layout,
	type PageStore
} from '../elastic/pager';
import { SqlBlockSpill, TieredPageStore, type SqlLike } from '../elastic/tiered-store';
import type { SiteEnv } from '../env';
import type { SitePhpDurableObject } from '../site-do';
import { isolateResidency } from './isolate';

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
		identity: [number, number][];
		heapStart: number;
		frameRuns: [number, number | null][];
		moduleBytes: number;
		moduleSha256: string;
		sourceSha256: string;
	};
}

/** the fewest frames a pager is built with; 64 frames of a stock first render made 59x the faults of 512 */
export const MIN_FRAMES = 64;

/** the most logical memory a paged guest may grow to unless `ELASTIC_CAP_MIB` says otherwise */
export const DEFAULT_CAP_MIB = 384;

/** spill rows one slice may write unless `ELASTIC_SPILL_ROWS` says otherwise; each is a billed write */
export const DEFAULT_SPILL_ROWS = 50_000;

/** the tiered store's pool in MiB when `ELASTIC_STORE` names none */
export const DEFAULT_POOL_MIB = 8;

/** the scratch table the tiered store spills into; dropped when a session ends */
export const SPILL_TABLE = 'cfw_pager_blocks';

/** what the `ELASTIC_*` vars ask for */
export interface ElasticConfig {
	/** frames the pager keeps resident, 64 KiB each */
	frames: number;
	/** `tiered` keeps `poolBytes` of evicted pages in the isolate and spills the rest to rows */
	store: { kind: 'tiered'; poolBytes: number } | { kind: 'derived' };
	/** the logical size past which the guest's grow is refused */
	capBytes: number;
	/** spill rows one slice may write before it stops with {@link SpillBudgetSpent} */
	spillRows: number;
}

/** thrown from the spill when a slice has written its row budget; the slice rolls back */
export class SpillBudgetSpent extends Error {
	constructor(readonly rows: number) {
		super(`ELASTIC_SPILL_ROWS: ${rows} spill rows written`);
	}
}

/** the positive integer a var holds, or undefined */
function whole(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * What `ELASTIC_FRAMES`, `ELASTIC_ARM`, `ELASTIC_STORE`, `ELASTIC_CAP_MIB` and `ELASTIC_SPILL_ROWS`
 * ask for, or undefined when paging is off: no frame count, a count under {@link MIN_FRAMES}, an arm
 * other than `call` or a store that does not parse.
 */
export function elasticConfig(env: SiteEnv | undefined): ElasticConfig | undefined {
	const frames = whole(env?.ELASTIC_FRAMES);
	if (frames === undefined || frames < MIN_FRAMES) return undefined;
	if (env?.ELASTIC_ARM !== undefined && String(env.ELASTIC_ARM) !== 'call') return undefined;
	const [kind, size] = String(env?.ELASTIC_STORE ?? 'tiered').split(':');
	let store: ElasticConfig['store'];
	if (kind === 'derived' && size === undefined) store = { kind };
	else if (kind === 'tiered') {
		const pool = size === undefined ? DEFAULT_POOL_MIB : whole(size);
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

/** whether this bundle carries the translated interpreter; only `wrangler.paged.jsonc` does */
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
	arm: ElasticArm | undefined = site.elasticArm
): PagedSession {
	if (!arm) throw new Error('this bundle carries no paged interpreter');
	site.dropInterpreter();
	const layout: Layout = {
		tableBase: arm.layout.tableBase,
		identity: arm.layout.identity,
		heapStart: arm.layout.heapStart,
		frameRuns: arm.layout.frameRuns.map(([lo, hi]) => [lo, hi ?? Infinity])
	};
	const physical = physicalPagesFor(layout, config.frames);
	const memory = new WebAssembly.Memory({ initial: physical, maximum: physical });
	let spill: SqlBlockSpill | undefined;
	let store: PageStore;
	if (config.store.kind === 'tiered') {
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
	const refusals: PagedSession['refusals'] = [];
	site.seamOverride = {
		factory: arm.factory,
		module: arm.module,
		elastic: {
			memory,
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
				// heapNow reads the logical size on a paged interpreter, so isolateNow overstates by the gap
				isolateCorrected: site.isolateNow() - site.heapNow() + memory.buffer.byteLength,
				residency: isolateResidency(),
				...extra
			};
		},
		end(extra) {
			site.lastElastic = session.report(extra);
			// the pager memory has maximum == initial; kept as the spare it would fail the next boot's grow
			const resident = site.php?.binary as { wasmMemory?: unknown } | undefined;
			if (resident) resident.wasmMemory = undefined;
			site.dropInterpreter();
			site.seamOverride = undefined;
			if (spill) site.sql.exec(`DROP TABLE IF EXISTS ${SPILL_TABLE}`);
		}
	};
	return session;
}
