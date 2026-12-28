import type { PagedGuest } from '@gmitch215/folio/continuation';
import { replayHandles, replayStreams, type StreamFS } from '../db/heap-store';
import { EpochCheckpointAdapter } from '../elastic/epoch-checkpoint';
import { epochRootKey, EpochRootStore } from '../elastic/epoch-root';
import { EpochPageStore } from '../elastic/epoch-store';
import type { SqlLike } from '../elastic/tiered-store';
import type { SitePhpDurableObject } from '../site-do';
import { bootImageEnabled, siteBootContext } from './boot/image';
import { elasticConfig } from './elastic';
import { keelTrace } from './keel-trace';
import {
	importPagedImage,
	PAGED_IMAGE_DIR,
	PAGED_IMAGE_OP,
	PAGED_IMAGE_ROWS_BUDGET,
	pagedImageIdentity,
	pagedImagePlan,
	pagedImageRows,
	restorePagedImage,
	type PagedImageImport,
	type PagedImageIndex,
	type PagedImageLayout,
	type PagedImageRestore
} from './paged-image';
import { secretStore } from './secrets';
import { leaseHeld } from './slice-lease';

/** the meta key that records the last import that failed, so the same generation is not retried */
const FAILED_KEY = 'paged-image-failed';

/** the pool an import's page store buffers before it writes rows; the elastic default of 8 MiB */
const IMPORT_POOL_BYTES = 8 * 1_048_576;

/** the paged image as a paged session sees it: why it is or is not restored, and how */
export type PagedBootImage = {
	reason: string;
	/** the identity the restore is valid under, as the generation a failure is recorded against */
	generation?: string;
	restore?: () => PagedImageRestore;
};

/** the reason a restore gives when no root is published; that is not a failure to record */
const NOT_PUBLISHED = 'no paged image is published';

/** the decision a paged boot makes about the image, before any byte is fetched */
export type PagedBootDecision = { use: true; generation: string } | { use: false; reason: string };

/**
 * Whether a paged boot may use the published image, and under which generation.
 *
 * The kill switch comes first; a live lease defers the import to a later boot rather than
 * running it inside a slice; a failed import for this generation is not retried.
 */
export function decidePagedImage(input: {
	enabled: boolean;
	leaseHeld: boolean;
	index?: PagedImageIndex;
	identity?: Record<string, string>;
	contextReason?: string;
	failed?: { generation: string; reason: string };
}): PagedBootDecision {
	if (!input.enabled) return { use: false, reason: 'off' };
	if (input.leaseHeld) return { use: false, reason: 'import deferred: a slice holds the lease' };
	if (!input.index) return { use: false, reason: 'no boot image is published' };
	if (!input.identity) return { use: false, reason: input.contextReason ?? 'not migrated yet' };
	const plan = pagedImagePlan(input.index, input.identity);
	if (!plan.use) return { use: false, reason: plan.reason };
	const generation = JSON.stringify(input.identity);
	if (input.failed?.generation === generation) return { use: false, reason: input.failed.reason };
	return { use: true, generation };
}

/** checks a parsed `index.json` names a paged image; the reason when it does not */
export function parsePagedImageIndex(value: unknown): PagedImageIndex | string {
	if (typeof value !== 'object' || value === null) return 'not an object';
	const v = value as Partial<Record<keyof PagedImageIndex, unknown>>;
	if (v.version !== 1) return 'unknown version';
	if (typeof v.identity !== 'object' || v.identity === null) return 'no identity';
	for (const [key, val] of Object.entries(v.identity))
		if (typeof val !== 'string') return `identity ${key} is not a string`;
	const byteLength = v.byteLength;
	if (typeof byteLength !== 'number' || byteLength <= 0 || byteLength % 65536 !== 0)
		return 'byteLength is not whole pages';
	if (!Array.isArray(v.chunks)) return 'no chunks';
	const chunks: PagedImageIndex['chunks'] = [];
	for (const chunk of v.chunks as unknown[]) {
		const c = chunk as { file?: unknown; pages?: unknown };
		if (typeof c.file !== 'string' || !Array.isArray(c.pages)) return 'a chunk has no file';
		if (!c.pages.every((p) => typeof p === 'number' && Number.isSafeInteger(p)))
			return `chunk ${c.file} has a page that is not a number`;
		chunks.push({ file: c.file, pages: c.pages as number[] });
	}
	return {
		version: 1,
		identity: v.identity as Record<string, string>,
		byteLength,
		rows: pagedImageRows(chunks.flatMap((chunk) => chunk.pages)),
		chunks,
		...(Array.isArray(v.handles) && Array.isArray(v.streams)
			? {
					handles: v.handles as PagedImageIndex['handles'],
					streams: v.streams as PagedImageIndex['streams']
				}
			: {})
	};
}

type AssetsFetcher = { fetch: (request: Request) => Promise<Response> };

const indexMemo = new WeakMap<object, Promise<PagedImageIndex | undefined>>();

/** the published paged index, read once per isolate; undefined when none is published */
export function loadPagedImageIndex(assets: AssetsFetcher): Promise<PagedImageIndex | undefined> {
	let pending = indexMemo.get(assets);
	if (!pending) {
		pending = (async () => {
			try {
				const res = await assets.fetch(
					new Request(`https://assets.local/${PAGED_IMAGE_DIR}/index.json`)
				);
				if (!res.ok) return undefined;
				const parsed = parsePagedImageIndex(await res.json());
				return typeof parsed === 'string' ? undefined : parsed;
			} catch {
				return undefined;
			}
		})();
		indexMemo.set(assets, pending);
	}
	return pending;
}

/** what the last import check of an object found, kept beside the object for the boot and stats */
export type PagedImageState = {
	ready: boolean;
	reason: string;
	index?: PagedImageIndex;
	adapter?: EpochCheckpointAdapter;
	context?: string;
	rows?: number;
	pages?: number;
	importMs?: number;
};

/** what one paged boot did with the image, for `/serve-stats` and the boot trace */
export type PagedBootRecord = {
	planReason: string;
	reason: string;
	restored: boolean;
	restoreMs: number;
	importRows: number;
	importPages: number;
	importMs: number;
};

const stateOf = new WeakMap<object, PagedImageState>();
const bootOf = new WeakMap<object, PagedBootRecord>();

/** the object's last import check, or undefined before one ran */
export function pagedImageStateOf(site: object): PagedImageState | undefined {
	return stateOf.get(site);
}

/** @internal test seam: sets the state a prime leaves for this object */
export function seedPagedImageState(site: object, state: PagedImageState): void {
	stateOf.set(site, state);
}

/** the object's last paged boot record, or undefined before one ran */
export function pagedBootOf(site: object): PagedBootRecord | undefined {
	return bootOf.get(site);
}

/**
 * Checks the published paged image and imports it when this object lacks it. Runs before a slice
 * takes the lease: the import fetches and writes, and a slice never does either.
 */
export async function primePagedImage(
	site: SitePhpDurableObject
): Promise<PagedImageState | undefined> {
	const arm = site.elasticArm;
	const frames = elasticConfig(site.env)?.frames;
	if (!arm || frames === undefined) return undefined;
	// a lease holder cannot be waited on, and the fetch below is not for inside a slice: keep what an
	// earlier prime, made before the lease, left
	if (leaseHeld(site))
		return (
			stateOf.get(site) ??
			save(site, { ready: false, reason: 'import deferred: a slice holds the lease' })
		);
	const enabled = bootImageEnabled(site.env);
	const assets = (site.env as { ASSETS?: AssetsFetcher } | undefined)?.ASSETS;
	const index = enabled && assets ? await loadPagedImageIndex(assets) : undefined;
	let identity: Record<string, string> | undefined;
	let context: string | undefined;
	let contextReason: string | undefined;
	if (index) {
		try {
			context = siteBootContext(site);
		} catch (e) {
			contextReason = `context unreadable: ${(e as Error).message}`;
		}
		if (context !== undefined)
			identity = pagedImageIdentity(
				arm.layout as PagedImageLayout,
				frames,
				index.byteLength,
				context
			);
		else contextReason ??= 'not migrated yet';
	}
	const failedRaw = site.metaGet(FAILED_KEY);
	const failed = failedRaw
		? (JSON.parse(failedRaw) as { generation: string; reason: string })
		: undefined;
	const decision = decidePagedImage({
		enabled,
		leaseHeld: leaseHeld(site),
		index,
		identity,
		contextReason,
		failed
	});
	if (!decision.use) return save(site, { ready: false, reason: decision.reason });

	const started = Date.now();
	try {
		const sql = site.sql as unknown as SqlLike;
		const { adapter, pages } = openPagedImageStore(site);
		const outcome: PagedImageImport = await importPagedImage({
			store: adapter,
			latest: adapter.latest(),
			index: index!,
			fetchChunk: async (file) => {
				const res = await assets!.fetch(
					new Request(`https://assets.local/${PAGED_IMAGE_DIR}/${file}`)
				);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return new Uint8Array(await res.arrayBuffer());
			},
			rowsWritten: () => pages.rowsWritten,
			dropAbove: (epoch) =>
				sql.exec(
					'DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch > ?',
					PAGED_IMAGE_OP,
					epoch
				),
			dropBelow: (epoch) =>
				sql.exec(
					'DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch < ?',
					PAGED_IMAGE_OP,
					epoch
				),
			txn: (fn) => site.storage.transactionSync(fn),
			budget: PAGED_IMAGE_ROWS_BUDGET
		});
		const imported = outcome.skipped ? undefined : outcome;
		keelTrace(site, 'paged-image', {
			outcome: outcome.skipped ? 'present' : 'imported',
			rows: imported?.rows ?? 0,
			pages: imported?.pages ?? 0
		});
		return save(site, {
			ready: true,
			reason: outcome.skipped ? 'paged image, already imported' : 'paged image, imported',
			index,
			adapter,
			context,
			rows: imported?.rows ?? 0,
			pages: imported?.pages ?? 0,
			importMs: Date.now() - started
		});
	} catch (e) {
		const reason = `import failed: ${(e as Error).message}`;
		site.metaSet(FAILED_KEY, JSON.stringify({ generation: decision.generation, reason }));
		keelTrace(site, 'paged-image', { outcome: 'failed', reason });
		return save(site, { ready: false, reason });
	}
}

/**
 * The object's image store: a page store committed at the image root's epoch, and the sealed root
 * that names it. The bake and the import open it the same way.
 */
export function openPagedImageStore(site: SitePhpDurableObject): {
	adapter: EpochCheckpointAdapter;
	pages: EpochPageStore;
} {
	const sql = site.sql as unknown as SqlLike;
	const sealed = secretStore(site).sealed;
	const roots = new EpochRootStore(sql, PAGED_IMAGE_OP, epochRootKey(sql, sealed), sealed);
	const pages = new EpochPageStore(sql, PAGED_IMAGE_OP, {
		poolBytes: IMPORT_POOL_BYTES,
		committedEpoch: roots.read()?.epoch ?? 0,
		rowBudget: PAGED_IMAGE_ROWS_BUDGET
	});
	return { adapter: new EpochCheckpointAdapter(pages, roots), pages };
}

function save(site: object, state: PagedImageState): PagedImageState {
	stateOf.set(site, state);
	return state;
}

/**
 * The paged image a session's boot may restore, given the frame count it was started with and the
 * pager it boots over. Its reason is the one the boot records when it does not restore.
 */
export function pagedImageFor(
	site: object,
	frames: number,
	layout: PagedImageLayout,
	pager: unknown
): PagedBootImage {
	const state = stateOf.get(site);
	if (!state) return { reason: 'no paged image check ran' };
	if (!state.ready || !state.index || !state.adapter || state.context === undefined)
		return { reason: state.reason };
	const identity = pagedImageIdentity(layout, frames, state.index.byteLength, state.context);
	const plan = pagedImagePlan(state.index, identity);
	if (!plan.use) return { reason: plan.reason };
	const adapter = state.adapter;
	const index = state.index;
	return {
		reason: 'paged image',
		generation: JSON.stringify(identity),
		restore: () => {
			const refused = replayHost(site as SitePhpDurableObject, index);
			return refused === undefined
				? restorePagedImage(adapter, pager as PagedGuest, identity)
				: { restored: false, reason: refused };
		}
	};
}

/** opens the image's files and re-registers its host handles, or says why it cannot */
function replayHost(site: SitePhpDurableObject, index: PagedImageIndex): string | undefined {
	const { handles, streams } = index;
	// pages copied without these call a handle that was never registered
	if (!handles || !streams) return 'image carries no handle table';
	if (handles.length === 0 && streams.length === 0) return undefined;
	const binary = site.php?.binary as unknown as
		(Record<string, unknown> & { FS: StreamFS }) | undefined;
	if (!binary) return 'no interpreter to hold its handles';
	if (replayStreams(binary.FS, streams).failed.length > 0) return 'fd replay failed';
	const replayed = replayHandles(site.handleIndex(binary as never), binary, handles);
	return replayed.failed.length > 0 ? 'vrzno handle replay failed' : undefined;
}

/** runs the paged image's restore at the boot's restore point and records what it cost */
export function restorePagedBoot(
	site: SitePhpDurableObject,
	image: PagedBootImage
): PagedBootRecord {
	const started = Date.now();
	const result = image.restore?.();
	const state = stateOf.get(site);
	if (
		result &&
		!result.restored &&
		result.reason !== NOT_PUBLISHED &&
		image.generation !== undefined
	)
		// the restore refused before it wrote the guest, so this boot continues plain on the same
		// session; the generation is not tried again
		site.metaSet(
			FAILED_KEY,
			JSON.stringify({
				generation: image.generation,
				reason: `restore failed: ${result.reason}`
			})
		);
	const record: PagedBootRecord = {
		planReason: image.reason,
		reason: !result
			? image.reason
			: result.restored
				? 'paged image, restored'
				: result.reason === NOT_PUBLISHED
					? NOT_PUBLISHED
					: `restore failed: ${result.reason}`,
		restored: result?.restored === true,
		restoreMs: Date.now() - started,
		importRows: state?.rows ?? 0,
		importPages: state?.pages ?? 0,
		importMs: state?.importMs ?? 0
	};
	bootOf.set(site, record);
	keelTrace(site, 'paged-boot', { ...record });
	return record;
}
