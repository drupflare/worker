import {
	captureHandles,
	captureStreams,
	dropSnapshotById,
	dropStaleSnapshots,
	ensureHeapTables,
	gcHeapSnapshots,
	type HandleIndex,
	latestSnapshotMeta,
	replayHandles,
	replayStreams,
	snapshotPageIndex,
	type StreamFS,
	streamRestoreInto,
	toStorableBytes,
	writeHeapSnapshot
} from '../../db/heap-store';
import { BOOT_KERNEL, HEAP_HOT_CAPTURE } from '../../drupal/php/site';
import type { SiteEnv } from '../../env';
import { hasDeploymentEnv } from '../../ops/deployment-env';
import {
	checkHeapSnapshot,
	emptyHeapIntegrityStats,
	noteHeapCheck,
	pruneHeapRecords,
	sealHeapSnapshot
} from '../../ops/heap-integrity';
import type { SitePhpDurableObject } from '../../site-do';
import { BOOT_IMAGE_REKEY_PHP } from '../../site/generated/assets';
import { cmsOf } from '../../util/cms';
import { errorMessage } from '../../util/errors';
import { phpRender } from '../../util/php';
import { firstRow } from '../../util/sql';
import { heapRestoreChunkBudget, heapSnapshotEnabled } from '../alarm';
import {
	HEAP_HOT_KEY,
	HEAP_IMAGE_ATTEMPTS_KEY,
	HEAP_IMAGE_KEY,
	HEAP_IMAGE_SHAPE_KEY
} from '../keys';
import type { HandleTableOps, Payload, SiteBinary } from '../types';

const PIN_STATE = Symbol('resident handle pinning');

interface PinState {
	table: HandleIndex;
	wrapper: unknown;
	pinned: Set<object>;
}

type PinnedBinary = SiteBinary & { [PIN_STATE]?: PinState };

/**
 * Keeps every vrzno handle alive for the interpreter's whole life.
 *
 * `Module.targets.byInteger` is a `WeakerMap` whose iterator deletes collected entries, so a handle
 * the heap still names can be gone by snapshot time; the pin runs before any PHP does.
 *
 * A second pin on the same binary replaces the first set instead of wrapping the first wrapper.
 */
export function pinHandles(site: SitePhpDurableObject, binary: SiteBinary): number {
	const state = (binary as PinnedBinary)[PIN_STATE];
	const current = site.handleIndex(binary);
	const table = state && current === state.wrapper ? state.table : current;
	if (!table) return 0;
	state?.pinned.clear();
	const pinned = new Set<object>();
	site.pinnedHandles = pinned;
	const wrapper = delegatingHandleTable(table, {
		onAdd: (o) => pinned.add(o)
	});
	(binary as unknown as { targets: unknown }).targets = wrapper;
	(binary as PinnedBinary)[PIN_STATE] = { table, wrapper, pinned };
	return pinned.size;
}

/**
 * A delegating stand-in for the handle table, with optional observers on `get` and `add`.
 *
 * A plain object, not a Proxy: `Module.targets.get` is non-writable and non-configurable, so the
 * object one level up is replaced (a get trap could only return the real value).
 */
export function delegatingHandleTable(
	table: HandleIndex,
	hooks: { onGet?: (id: number, value: unknown) => void; onAdd?: (o: object) => void } = {}
): Record<string, unknown> {
	const real = table as unknown as HandleTableOps;
	return {
		byObject: table.byObject,
		byInteger: table.byInteger,
		get id(): number {
			return table.id;
		},
		set id(v: number) {
			table.id = v;
		},
		get: (id: number) => {
			const v = real.get(id);
			hooks.onGet?.(id, v);
			return v;
		},
		add: (o: object) => {
			const id = real.add(o);
			hooks.onAdd?.(o);
			return id;
		},
		getId: (o: object) => real.getId(o),
		has: (o: object) => real.has(o),
		hasId: (id: number) => real.hasId(id),
		remove: (id: number) => real.remove(id)
	};
}

/**
 * Writes this object's booted heap into its own SQLite.
 *
 * Post-boot, pre-render: a rendered heap is a request-contaminated heap.
 *
 * The fd table and the vrzno handle table (see `HandleRecord`) travel with the bytes: the open
 * descriptors are what a restore depends on, and the heap stores `Module.targets` ids as bare
 * integers.
 *
 * The root of what was written is sealed in key-value storage in the same synchronous run, so no
 * request can run between the rows and their record.
 */
export async function snapshotHeap(
	site: SitePhpDurableObject,
	opts: { chunkBytes?: number; keepPrevious?: boolean } = {}
): Promise<Payload> {
	const { binary } = await site.ensurePhp();
	const heap = site.heapBytes(binary);
	if (!heap) return { ok: false, error: 'no reachable heap on this binary' };
	ensureHeapTables(site.sql);
	const streams = captureStreams(binary.FS as unknown as StreamFS);
	const handles = captureHandles(
		site.handleIndex(binary),
		binary as unknown as Record<string, unknown>
	);
	const t0 = Date.now();
	const { root, ...written } = writeHeapSnapshot(site.sql, {
		// the live view, not a copy: nothing before the last chunk insert can grow the heap, and a
		// copy spent a second 64 MB when the isolate had none (`exceededMemory` on the edge)
		heap,
		streams,
		handles: handles.handles,
		generation: String(site.heapGeneration() ?? ''),
		nowMs: site.nowMs(),
		// fixed at write time because a streaming restore locates chunks by `seq * chunkBytes`
		// (one 2 MB chunk cost 21-52 ms of cpuTime per firing on the edge)
		chunkBytes: opts.chunkBytes
	});
	const sealed = site.secretStore().sealed;
	sealHeapSnapshot(sealed, written.id, root);
	// one snapshot is all a restore needs; an unbounded table of 40 MB images would be worse than
	// the watchdog table. The hot capture keeps the cold image until it knows which is smaller.
	const dropped = opts.keepPrevious ? 0 : gcHeapSnapshots(site.sql, 1);
	pruneHeapRecords(sealed, site.sql);
	return {
		ok: true,
		...written,
		droppedOlder: dropped,
		streams: streams.length,
		handles: handles.handles.length,
		// reported at snapshot time too: a handle nothing can name makes the image unrestorable
		unnameableHandles: handles.unnameable,
		heapBytes: heap.length,
		elapsedMs: Date.now() - t0
	};
}

/**
 * Takes this site's one heap image, on an alarm that arrives with no interpreter.
 *
 * It never drops a resident interpreter (that holds two linear memories at once and destroys live
 * state); it waits for an alarm that finds `php === null`, which provisioning and
 * `recycleIfOversized()` produce. A site that never does simply never images
 * (`imagedGeneration: null` on `/heap`).
 */
export async function snapshotStep(site: SitePhpDurableObject): Promise<Payload | undefined> {
	// gates the producer (`HEAP_SNAPSHOT` gates the restore); off by default because a restore
	// costs ~648 ms more cpuTime than booting (1,912 vs 1,264 ms median) and ~8 MB a site. `hot`
	// takes this cold image too, for a site whose fills never run before the alarm.
	const requested = String(site.env?.HEAP_IMAGE ?? '0');
	if ((requested !== '1' && requested !== 'hot') || hasDeploymentEnv(site.env)) return undefined;
	if (!heapSnapshotEnabled(site.env)) return undefined;
	if (site.isPoolLane()) return undefined;
	// a resident interpreter is not this object's to take
	if (site.php !== undefined) return undefined;
	const generation = site.heapGeneration();
	if (generation === undefined) return undefined;
	if (site.metaGet(HEAP_IMAGE_KEY) === generation) {
		// the mark says imaged; a restore that refused the image deleted it, and then it is owed again
		ensureHeapTables(site.sql);
		if (latestSnapshotMeta(site.sql, generation) !== undefined) return undefined;
	}
	// three strikes per generation (not lifetime, or three module installs would stop imaging) so
	// an image that cannot be taken does not own the alarm chain
	const attempts = site.imageAttempts(generation);
	if (attempts >= 3) return undefined;
	// never over an image somebody else took (`gcHeapSnapshots()` keeps exactly one)
	ensureHeapTables(site.sql);
	const sealed = site.secretStore().sealed;
	const held = latestSnapshotMeta(site.sql, generation);
	if (held !== undefined) {
		const check = checkHeapSnapshot(sealed, site.sql, held.id);
		noteHeapCheck((site.heapIntegrity ??= emptyHeapIntegrityStats()), check);
		if (check.ok) {
			site.metaSet(HEAP_IMAGE_KEY, generation);
			return undefined;
		}
		// rows nobody sealed are not an image anybody took
		dropSnapshotById(site.sql, held.id);
		pruneHeapRecords(sealed, site.sql);
	}
	site.metaSet(HEAP_IMAGE_ATTEMPTS_KEY, `${generation} ${attempts + 1}`);
	try {
		// `ensurePhp()` alone holds 47 non-zero pages and no descriptors; the kernel boot is what a
		// restore skips
		await site.runJson(BOOT_KERNEL);
		const snap = await site.snapshotHeap();
		if (snap.ok === true) {
			site.metaSet(HEAP_IMAGE_KEY, generation);
			site.metaSet(HEAP_IMAGE_SHAPE_KEY, `${snap.id} cold`);
		}
		return { heapImage: snap };
	} catch (e: any) {
		return { heapImage: { ok: false, error: String(e?.message ?? e) } };
	}
}

/** a cold image is taken before any render; a hot one after the fill's anonymous render */
export type HeapImageShape = 'cold' | 'hot' | 'unknown';

/** what the hot capture did on its last attempt, read by `/heap` */
export interface HotCapture {
	taken: boolean;
	reason?: string;
	id?: number;
	byteLength?: number;
	coldBytes?: number;
	elapsedMs?: number;
}

/** refusals the hot capture makes for one generation before it stops trying */
const HOT_ATTEMPTS = 3;

/** whether the hot image replaces the cold one: only when it is strictly smaller, or there is none */
export function hotWins(coldBytes: number | undefined, hotBytes: number): boolean {
	return coldBytes === undefined || hotBytes < coldBytes;
}

/** whether `HEAP_IMAGE=hot` asks for the hot capture, with the heap restore on to read it */
export function hotImageRequested(env?: SiteEnv): boolean {
	return String(env?.HEAP_IMAGE ?? '0') === 'hot' && heapSnapshotEnabled(env);
}

/**
 * Why the hot capture may not run for this fill, or undefined when it may.
 *
 * An inline visitor render is never imaged, and neither is a render that set a session, a cookie or
 * a uid: those are a visitor's, not the site's.
 */
export function hotCaptureBlocker(input: {
	cms: string;
	alarmFill: boolean;
	anonymous: boolean;
	poolLane: boolean;
	resident: boolean;
	generation: string | undefined;
}): string | undefined {
	if (input.cms !== 'drupal') return 'not a drupal site';
	if (!input.alarmFill) return 'an inline visitor render';
	if (!input.anonymous) return 'the render was not an anonymous cacheable GET';
	if (input.poolLane) return 'a pool lane';
	if (!input.resident) return 'no resident interpreter';
	if (input.generation === undefined) return 'no pack generation';
	return undefined;
}

/** the shape recorded for a snapshot, or `unknown` when the record is missing or names another one */
export function imageShape(site: SitePhpDurableObject, snapshotId: number): HeapImageShape {
	const [id, shape] = (site.metaGet(HEAP_IMAGE_SHAPE_KEY) ?? '').split(' ');
	if (Number(id) !== snapshotId) return 'unknown';
	return shape === 'hot' || shape === 'cold' ? shape : 'unknown';
}

/**
 * Takes the hot image from a fill's own anonymous render, and keeps the smaller of it and the cold one.
 *
 * Runs at most once per generation for a taken image, and three times for refusals. The guard
 * refuses a render that left a session, a cookie or a uid behind; otherwise it runs the request-start
 * reset, so the heap is read at the point a request starts. Restore then runs the boot image's rekey,
 * which reseeds `mt_rand`: every restore of one image would otherwise draw the same numbers.
 *
 * @returns undefined when nothing was asked or the capture was already settled for this generation
 */
export async function captureHotImage(
	site: SitePhpDurableObject,
	input: { alarmFill: boolean; anonymous: boolean }
): Promise<HotCapture | undefined> {
	if (!hotImageRequested(site.env)) return undefined;
	const generation = site.heapGeneration();
	const blocker = hotCaptureBlocker({
		cms: cmsOf(site.env),
		alarmFill: input.alarmFill,
		anonymous: input.anonymous,
		poolLane: site.isPoolLane(),
		resident: site.php !== undefined,
		generation
	});
	if (blocker !== undefined || generation === undefined) {
		return (site.lastHotCapture = { taken: false, reason: blocker ?? 'no pack generation' });
	}
	const state = site.metaGet(HEAP_HOT_KEY) ?? '';
	const used = state.startsWith(`${generation} `) ? state.slice(generation.length + 1) : '';
	if (used === 'done') return undefined;
	const attempts = Number(used) || 0;
	if (attempts >= HOT_ATTEMPTS) return undefined;
	const refuse = (reason: string): HotCapture => {
		site.metaSet(HEAP_HOT_KEY, `${generation} ${attempts + 1}`);
		return (site.lastHotCapture = { taken: false, reason });
	};

	ensureHeapTables(site.sql);
	const held = latestSnapshotMeta(site.sql, generation);
	if (held !== undefined && imageShape(site, held.id) === 'hot') {
		site.metaSet(HEAP_HOT_KEY, `${generation} done`);
		return undefined;
	}

	const guard = (await site
		.runJson(HEAP_HOT_CAPTURE)
		.catch((e) => ({ ok: false, reason: errorMessage(e) }))) as {
		ok?: unknown;
		reason?: unknown;
	};
	if (guard.ok !== true) return refuse(String(guard.reason ?? 'the guard refused the render'));

	const snap = await site.snapshotHeap({ keepPrevious: true });
	if (snap.ok !== true) return refuse(`snapshot: ${String(snap.error ?? 'failed')}`);
	const fresh = latestSnapshotMeta(site.sql, generation);
	if (fresh === undefined) return refuse('the snapshot left no row');
	const sealed = site.secretStore().sealed;
	if (!hotWins(held?.byteLength, fresh.byteLength)) {
		dropSnapshotById(site.sql, fresh.id);
		pruneHeapRecords(sealed, site.sql);
		site.metaSet(HEAP_HOT_KEY, `${generation} done`);
		return (site.lastHotCapture = {
			taken: false,
			reason: 'the cold image is no larger',
			coldBytes: held?.byteLength,
			byteLength: fresh.byteLength
		});
	}
	if (held !== undefined) dropSnapshotById(site.sql, held.id);
	pruneHeapRecords(sealed, site.sql);
	site.metaSet(HEAP_IMAGE_SHAPE_KEY, `${fresh.id} hot`);
	site.metaSet(HEAP_IMAGE_KEY, generation);
	site.metaSet(HEAP_HOT_KEY, `${generation} done`);
	return (site.lastHotCapture = {
		taken: true,
		id: fresh.id,
		byteLength: fresh.byteLength,
		coldBytes: held?.byteLength,
		elapsedMs: Number(snap.elapsedMs ?? 0)
	});
}

/**
 * The initialisation a restored hot image needs: the boot image's rekey, which reseeds `mt_rand` and
 * drops the memory bins the render filled. Config is this site's own, so it is not reset.
 *
 * @returns the errors the rekey reported, or undefined when it ran clean
 */
export async function rekeyHotRestore(
	site: SitePhpDurableObject
): Promise<{ error?: string; steps: string[] }> {
	const out = (await site
		.runJson(phpRender(BOOT_IMAGE_REKEY_PHP, { RESET_CONFIG: 'false' }))
		.catch((e) => ({ errors: [errorMessage(e)] }))) as {
		errors?: unknown[];
		steps?: unknown[];
	};
	const errors = Array.isArray(out.errors) ? out.errors : [];
	const steps = Array.isArray(out.steps) ? out.steps.map(String) : [];
	return { error: errors.length > 0 ? errors.map(String).join('; ') : undefined, steps };
}

/**
 * Restores a stored heap into this instance, or explains why it refused.
 *
 * Called after the mount, bridge and capabilities are installed: they populate the JS side that
 * the heap's vrzno handles index into.
 *
 * The stored rows are hashed and compared to the root sealed outside SQL before anything else
 * touches the instance; an image with no record, or with rows that hash to another root, is
 * deleted and the boot continues from the pack. The fd table is asserted before the memcpy and a
 * refusal is loud: dropped sqlite descriptors give a locking-protocol error after an 80-120 s
 * stall (a hung request on the edge), while a refusal costs one boot.
 */
export async function tryRestoreHeap(
	site: SitePhpDurableObject,
	binary: SiteBinary,
	opts: { maxChunks?: number } = {}
): Promise<Payload> {
	// the boot path reads these before anything wrote them and can meet a table older than the
	// code (`CREATE TABLE IF NOT EXISTS` adds no column, so "no such column: handle_table")
	ensureHeapTables(site.sql);
	const generation = site.heapGeneration();
	const meta = latestSnapshotMeta(site.sql, String(generation ?? ''));
	if (!meta) {
		// every stored image is for another generation; pruning here (not at `/__enable`) also
		// catches an uninstall driven from Drupal's own UI, which reaches no host route
		const dropped = generation === undefined ? 0 : dropStaleSnapshots(site.sql, generation);
		pruneHeapRecords(site.secretStore().sealed, site.sql);
		return {
			restored: false,
			reason: 'no snapshot for this pack generation',
			droppedStale: dropped
		};
	}

	const live = site.heapBytes(binary);
	if (!live) return { restored: false, reason: 'no reachable heap on this binary' };
	if (live.length < meta.byteLength) {
		// the snapshot came from a larger INITIAL_MEMORY
		return {
			restored: false,
			reason: `heap is ${live.length} bytes, snapshot is ${meta.byteLength}`
		};
	}

	// before the page index, the fd table and the handle table are read, and before any of them
	// touches this instance: all of them steer the restore and all of them are in the root
	const sealed = site.secretStore().sealed;
	const tVerify = Date.now();
	const check = checkHeapSnapshot(sealed, site.sql, meta.id);
	const verifyMs = Date.now() - tVerify;
	noteHeapCheck((site.heapIntegrity ??= emptyHeapIntegrityStats()), check);
	if (!check.ok) {
		dropSnapshotById(site.sql, meta.id);
		pruneHeapRecords(sealed, site.sql);
		return {
			restored: false,
			reason: `heap image refused: ${check.reason}`,
			integrity: check.reason
		};
	}

	const index = snapshotPageIndex(site.sql, meta.id);
	if (!index) return { restored: false, reason: 'snapshot metadata without a page index' };

	// the fd assertion, before anything touches linear memory (a no-op on the DO path: the
	// database is a host call, so there are no descriptors above stdio)
	const replay = replayStreams(binary.FS as unknown as StreamFS, index.streams);
	if (replay.failed.length > 0) {
		return {
			restored: false,
			reason: 'fd replay failed; refusing before any bytes land',
			failed: replay.failed
		};
	}

	// the heap holds `Module.targets` ids as integers, so each handle is a dead index until
	// re-registered at the same id (else `TypeError: target is not a function`); refuse early
	const handles = replayHandles(
		site.handleIndex(binary),
		binary as unknown as Record<string, unknown>,
		index.handles
	);
	if (handles.failed.length > 0) {
		return {
			restored: false,
			reason: 'vrzno handle replay failed; refusing before any bytes land',
			failedHandles: handles.failed
		};
	}

	// the image never had a tail past its own length, so zero what a reused memory left there
	if (live.length > meta.byteLength) live.fill(0, meta.byteLength);
	const t0 = Date.now();
	const shape = imageShape(site, meta.id);
	// nothing larger than one chunk is allocated: the isolate ceiling is non-monotone (128 MiB
	// failed while 160 succeeded)
	const applied = streamRestoreInto(site.sql, live, {
		meta,
		pageIndex: index.pageIndex,
		limit: opts.maxChunks,
		chunkDigests: check.chunkDigests
	});
	const counts = {
		hashPasses: 1 + applied.hashPasses,
		hashedBytes: check.hashedBytes + applied.hashedBytes,
		inflatedBytes: applied.inflatedBytes
	};
	site.heapRestoreCursor = applied.complete
		? undefined
		: {
				snapshotId: meta.id,
				nextChunk: applied.nextChunk,
				totalChunks: applied.totalChunks,
				bytesWritten: applied.bytesWritten,
				firings: 1,
				verified: {
					meta,
					pageIndex: index.pageIndex,
					chunkDigests: check.chunkDigests,
					shape
				},
				counts
			};
	return {
		restored: applied.complete,
		partial: !applied.complete,
		bytes: meta.byteLength,
		digest: meta.digest,
		streamsReplayed: replay.replayed.length,
		handlesReplayed: handles.replayed.length,
		handleNextId: handles.nextId,
		verifyMs,
		memcpyMs: Date.now() - t0,
		...applied,
		...counts,
		shape
	};
}

/**
 * Flips one byte of a stored chunk and leaves its digest alone, so the next restore must refuse.
 *
 * Makes the refusal executable in production, not only in a test: a chunk with the wrong bytes
 * gives a heap of the right length that renders subtly wrong with no error. The stored digest is
 * left untouched; corrupting both would restore cleanly and prove nothing.
 */
export function corruptStoredChunk(site: SitePhpDurableObject, seq: number): Payload {
	const meta = latestSnapshotMeta(site.sql, String(site.heapGeneration() ?? ''));
	if (!meta) return { ok: false, reason: 'no snapshot for this pack generation' };
	const row = firstRow(
		site.sql.exec(
			'SELECT bytes, digest FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = ?',
			meta.id,
			seq
		)
	) as { bytes: ArrayBufferLike | Uint8Array; digest: string } | undefined;
	if (!row) return { ok: false, reason: `snapshot ${meta.id} has no chunk ${seq}` };

	const bytes = toStorableBytes(row.bytes);
	const at = Math.floor(bytes.length / 2);
	const was = bytes[at] ?? 0;
	const copy = new Uint8Array(bytes);
	copy[at] = was ^ 0xff;
	site.sql.exec(
		'UPDATE cfw_heap_chunk SET bytes = ? WHERE snapshot_id = ? AND seq = ?',
		copy,
		meta.id,
		seq
	);
	return {
		ok: true,
		snapshotId: meta.id,
		seq,
		byteOffset: at,
		was,
		now: copy[at],
		digestLeftIntact: row.digest,
		next: 'GET /heap?op=restore -- the restore must refuse with a chunk digest mismatch'
	};
}

/**
 * Applies the next slice of an in-flight restore. Driven by `alarm()`, never by a request.
 *
 * The heap is read from the live binary each firing, since the cursor only means something for the
 * mounted heap. The cursor is in-memory, so it dies with the isolate and the next boot restarts at
 * chunk 0. It carries what the first firing verified against the sealed root, and each chunk is
 * checked against those digests as it lands; a cursor without them refuses.
 */
export async function restoreStepOnce(site: SitePhpDurableObject): Promise<Payload | undefined> {
	const cursor = site.heapRestoreCursor;
	if (!cursor) return undefined;
	if (!site.php) {
		// unreachable in practice; resuming at chunk N onto a zeroed heap would report success
		site.heapRestoreCursor = undefined;
		return {
			heapRestore: { restored: false, reason: 'isolate replaced; restarting at chunk 0' }
		};
	}

	const verified = cursor.verified;
	const live = site.heapBytes(site.php.binary);
	if (!verified || !live || verified.meta.id !== cursor.snapshotId) {
		// chunks already landed, so the heap is dropped with the cursor
		site.heapRestoreCursor = undefined;
		site.php = undefined;
		return {
			heapRestore: {
				restored: false,
				reason: verified
					? 'snapshot changed under an in-flight restore'
					: 'restore cursor holds no verified image',
				discardedHeap: true
			}
		};
	}

	const t0 = Date.now();
	let applied;
	try {
		applied = streamRestoreInto(site.sql, live, {
			meta: verified.meta,
			pageIndex: verified.pageIndex,
			chunkDigests: verified.chunkDigests,
			from: cursor.nextChunk,
			limit: heapRestoreChunkBudget(site.env)
		});
	} catch (e) {
		// a digest refusal mid-restore leaves the heap partly overwritten: drop it and let the next
		// request boot from the pack
		site.heapRestoreCursor = undefined;
		site.php = undefined;
		site.heapRestore = {
			restored: false,
			reason: String((e as Error)?.message ?? e),
			discardedHeap: true
		};
		return { heapRestore: site.heapRestore };
	}

	cursor.nextChunk = applied.nextChunk;
	cursor.bytesWritten += applied.bytesWritten;
	cursor.firings += 1;
	const counts = cursor.counts ?? { hashPasses: 0, hashedBytes: 0, inflatedBytes: 0 };
	cursor.counts = {
		hashPasses: counts.hashPasses + applied.hashPasses,
		hashedBytes: counts.hashedBytes + applied.hashedBytes,
		inflatedBytes: counts.inflatedBytes + applied.inflatedBytes
	};
	if (applied.complete && verified.shape === 'hot') {
		const rekeyed = await rekeyHotRestore(site);
		if (rekeyed.error !== undefined) {
			site.heapRestoreCursor = undefined;
			site.php = undefined;
			site.heapRestore = {
				restored: false,
				reason: `rekey after a hot restore: ${rekeyed.error}`,
				discardedHeap: true
			};
			return { heapRestore: site.heapRestore };
		}
	}
	site.heapRestoreCursor = applied.complete ? undefined : cursor;
	site.heapRestore = {
		restored: applied.complete,
		partial: !applied.complete,
		bytes: verified.meta.byteLength,
		digest: verified.meta.digest,
		chunksApplied: cursor.nextChunk,
		totalChunks: applied.totalChunks,
		bytesWritten: cursor.bytesWritten,
		firings: cursor.firings,
		memcpyMs: Date.now() - t0,
		codec: applied.codec,
		shape: verified.shape,
		...cursor.counts
	};
	return { heapRestore: site.heapRestore };
}

/**
 * The emscripten heap as bytes (`HEAPU8`, else `wasmMemory`; php-wasm types neither);
 * undefined if neither exists.
 */
export function heapBytes(binary: SiteBinary): Uint8Array | undefined {
	const b = binary as unknown as {
		HEAPU8?: unknown;
		wasmMemory?: { buffer?: ArrayBufferLike };
	};
	if (b.HEAPU8 instanceof Uint8Array) return b.HEAPU8;
	const buf = b.wasmMemory?.buffer;
	if (buf) return new Uint8Array(buf);
	return undefined;
}

/**
 * The vrzno handle table (`Module.targets`), shape-checked; undefined when absent, which a
 * restore refuses on.
 */
export function handleIndex(binary: SiteBinary): HandleIndex | undefined {
	const t = (binary as unknown as { targets?: unknown }).targets as HandleIndex | undefined;
	if (!t || typeof t !== 'object') return undefined;
	const ok =
		typeof t.id === 'number' &&
		typeof t.byObject?.set === 'function' &&
		typeof t.byInteger?.set === 'function' &&
		typeof (t.byInteger as unknown as { [Symbol.iterator]?: unknown })[Symbol.iterator] ===
			'function';
	return ok ? t : undefined;
}
